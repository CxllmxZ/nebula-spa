/**
 * Booking queries
 *
 * All DB access related to bookings table.
 * Business logic layer — no HTTP concerns.
 */

import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  inArray,
  like,
  lt,
  lte,
  or,
  sql,
} from "drizzle-orm";
import { getDb } from "@/lib/db";
import { bookings, services } from "@/lib/db/schema";
import type { Booking } from "@/lib/db/schema";
import {
  bangkokDateTimeToUtc,
  getBangkokDayRange,
  getBangkokWeekRange,
  getBangkokMonthRange,
  BANGKOK_TZ,
} from "@/lib/datetime";
import { getAvailableSlots, hasBookingConflict } from "./availability";
import { generateBookingCode } from "@/lib/nanoid";
import type { AdminBookingFilter } from "@/lib/validations";
import { formatInTimeZone } from "date-fns-tz";
import { ADVANCE_BOOKING_DAYS } from "@/lib/booking-rules";

// ─────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────

export interface CreateBookingInput {
  serviceId: number;
  date: string; // YYYY-MM-DD (Bangkok)
  time: string; // HH:MM (Bangkok)
  customerName: string;
  customerPhone: string;
  notes?: string;
}

/**
 * Result includes joined service data — needed for LINE notification
 * and confirmation page display.
 */
export interface CreateBookingResult {
  booking: Booking;
  serviceName: string;
}

/**
 * Business errors — route handler maps to HTTP status.
 */
export class BookingError extends Error {
  constructor(
    public code:
      | "SERVICE_NOT_FOUND"
      | "SLOT_CONFLICT"
      | "SLOT_UNAVAILABLE"
      | "PAST_DATE"
      | "BEYOND_ADVANCE_LIMIT"
      | "CODE_GENERATION_FAILED",
    message: string,
  ) {
    super(message);
    this.name = "BookingError";
  }
}

const CODE_RETRY_ATTEMPTS = 3;

// ─────────────────────────────────────────────────────────────
// Public API
// ─────────────────────────────────────────────────────────────

/**
 * Create a new booking.
 *
 * Flow:
 *   1. Fetch service — must exist + active
 *   2. Compute starts_at/ends_at from date/time + service duration
 *   3. Validate advance booking limit (ADVANCE_BOOKING_DAYS, วันปฏิทินไทย)
 *   4. Check race-condition conflict
 *   4b. Slot must be bookable — same rules as the time picker
 *       (business hours, closed day, blocked slots, 30-min grid)
 *   5. Generate unique code (retry on collision)
 *   6. INSERT with snapshot (price + duration frozen at booking time)
 *
 * @throws BookingError on validation/conflict/collision
 */
export async function createBooking(
  input: CreateBookingInput,
): Promise<CreateBookingResult> {
  const db = await getDb();

  // ─── Step 1: Fetch service ────────────────────────────────
  const [service] = await db
    .select({
      id: services.id,
      name: services.name,
      durationMin: services.durationMin,
      price: services.price,
    })
    .from(services)
    .where(and(eq(services.id, input.serviceId), eq(services.isActive, true)))
    .limit(1);

  if (!service) {
    throw new BookingError("SERVICE_NOT_FOUND", "บริการที่เลือกไม่พร้อมใช้งาน");
  }

  // ─── Step 2: Compute timestamps ───────────────────────────
  const startsAt = bangkokDateTimeToUtc(input.date, input.time);
  const endsAt = new Date(startsAt.getTime() + service.durationMin * 60 * 1000);

  // ─── Step 3: Validate date range ──────────────────────────
  const now = new Date();
  if (startsAt <= now) {
    throw new BookingError("PAST_DATE", "ไม่สามารถจองในเวลาที่ผ่านมาแล้ว");
  }

  // เทียบเป็นวันปฏิทิน (เหมือนหน้าเลือกวัน) — เดิมเทียบเป็นชั่วโมง ทำให้วันสุดท้าย
  // จองช่วงเย็นไม่ได้ทั้งที่ปฏิทินให้กด
  const todayBkk = formatInTimeZone(now, BANGKOK_TZ, "yyyy-MM-dd");
  if (input.date > addDays(todayBkk, ADVANCE_BOOKING_DAYS)) {
    throw new BookingError(
      "BEYOND_ADVANCE_LIMIT",
      `จองล่วงหน้าได้ไม่เกิน ${ADVANCE_BOOKING_DAYS} วัน`,
    );
  }

  // ─── Step 4: Race-condition guard ─────────────────────────
  if (await hasBookingConflict(startsAt, endsAt)) {
    throw new BookingError("SLOT_CONFLICT", "ช่วงเวลานี้ถูกจองไปแล้ว");
  }

  // ─── Step 4b: Slot must still be bookable ─────────────────
  // หน้าเว็บซ่อนช่องที่จองไม่ได้อยู่แล้ว แต่ต้องเช็คซ้ำที่ server เพราะ:
  //   - หน้าเว็บเปิดค้างไว้ ก่อนร้านเพิ่มวันหยุด/ปิดวันนั้น
  //   - มีคนยิง API ตรง
  // ใช้ตัวคำนวณเดียวกับหน้าเว็บ → กฎตรงกันเสมอ
  const slots = await getAvailableSlots(service.id, input.date);
  const isBookable = slots.some(
    (s) => s.start.getTime() === startsAt.getTime(),
  );
  if (!isBookable) {
    throw new BookingError(
      "SLOT_UNAVAILABLE",
      "ช่วงเวลานี้ไม่เปิดรับจอง กรุณาเลือกเวลาใหม่",
    );
  }

  // ─── Step 4c: จองครั้งที่เท่าไหร่ของเบอร์นี้ (Migration 0004) ─
  // นับทุกสถานะ (รวมที่ยกเลิก) — วิเคราะห์ทีหลังกรองเองได้
  // เบอร์ที่ถูกปิดบังไปแล้วเป็น "0xxxxx" → ไม่ชนกับเบอร์จริง
  const [{ previous }] = await db
    .select({ previous: count() })
    .from(bookings)
    .where(eq(bookings.customerPhone, input.customerPhone));
  const customerBookingNo = previous + 1;

  // ─── Step 5-6: Generate code + atomic insert (Day 44) ─────
  // เช็คชน + INSERT ใน SQL คำสั่งเดียว (INSERT ... SELECT ... WHERE NOT EXISTS)
  // → 2 คนกดจองช่วงเดียวกันพร้อมกัน ได้แค่คนเดียว (D1 รันทีละคำสั่ง)
  // Step 4 ด้านบนยังเก็บไว้ = ตอบเร็วกรณีปกติ / ตัวนี้ = ด่านจริงกัน race
  for (let attempt = 0; attempt < CODE_RETRY_ATTEMPTS; attempt++) {
    const code = generateBookingCode();

    try {
      const id = await insertIfSlotFree({
        code,
        customerName: input.customerName,
        customerPhone: input.customerPhone,
        serviceId: service.id,
        startsAt,
        endsAt,
        // Snapshot — booking record must survive service price changes
        durationMin: service.durationMin,
        price: service.price,
        notes: input.notes ?? null,
        customerBookingNo,
      });

      if (id === null) {
        // อีกคนจองช่วงนี้ไปก่อนเสี้ยววินาที
        throw new BookingError("SLOT_CONFLICT", "ช่วงเวลานี้ถูกจองไปแล้ว");
      }

      const [booking] = await db
        .select()
        .from(bookings)
        .where(eq(bookings.id, id))
        .limit(1);

      return { booking, serviceName: service.name };
    } catch (err) {
      // SQLite unique constraint violation (code ซ้ำ) → retry
      if (isUniqueViolation(err) && attempt < CODE_RETRY_ATTEMPTS - 1) {
        continue;
      }
      throw err;
    }
  }

  // Should not reach — all retries exhausted
  throw new BookingError(
    "CODE_GENERATION_FAILED",
    "ไม่สามารถสร้างรหัสจองได้ กรุณาลองใหม่",
  );
}

/**
 * Fetch booking by code — for confirmation page.
 * Returns booking + service name for display.
 */
export async function getBookingByCode(
  code: string,
): Promise<(Booking & { serviceName: string }) | null> {
  const db = await getDb();

  const [result] = await db
    .select({
      // spread all booking fields
      id: bookings.id,
      code: bookings.code,
      customerName: bookings.customerName,
      customerPhone: bookings.customerPhone,
      serviceId: bookings.serviceId,
      startsAt: bookings.startsAt,
      endsAt: bookings.endsAt,
      durationMin: bookings.durationMin,
      price: bookings.price,
      status: bookings.status,
      notes: bookings.notes,
      createdAt: bookings.createdAt,
      customerId: bookings.customerId,
      updatedAt: bookings.updatedAt,
      cancelledBy: bookings.cancelledBy,
      cancelledAt: bookings.cancelledAt,
      cancelReason: bookings.cancelReason,
      customerBookingNo: bookings.customerBookingNo,
      anonymizedAt: bookings.anonymizedAt,
      // joined
      serviceName: services.name,
    })
    .from(bookings)
    .leftJoin(services, eq(bookings.serviceId, services.id))
    .where(eq(bookings.code, code))
    .limit(1);

  if (!result) return null;

  return {
    ...result,
    serviceName: result.serviceName ?? "(บริการที่ถูกลบ)",
  };
}

// ─────────────────────────────────────────────────────────────
// Internal helpers
// ─────────────────────────────────────────────────────────────

/** "YYYY-MM-DD" + n วัน (วันปฏิทิน ไม่มี timezone) */
function addDays(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** สถานะที่ไม่กินช่วงเวลา — ต้องตรงกับ NON_BLOCKING_STATUSES ใน availability.ts */
const NON_BLOCKING = ["cancelled", "no-show"] as const;

const toSec = (d: Date) => Math.floor(d.getTime() / 1000);

/**
 * INSERT เฉพาะเมื่อไม่มีคิว active ที่ทับช่วงเวลา — SQL คำสั่งเดียว (atomic)
 * @returns id ที่สร้าง หรือ null ถ้าชน
 *
 * raw SQL → ต้องแปลง Date เป็นวินาทีเอง + เติม updated_at เอง
 * (schema: updated_at ใช้ $defaultFn ฝั่งแอป ไม่มี DB default)
 */
async function insertIfSlotFree(v: {
  code: string;
  customerName: string;
  customerPhone: string;
  serviceId: number;
  startsAt: Date;
  endsAt: Date;
  durationMin: number;
  price: number;
  notes: string | null;
  customerBookingNo: number;
}): Promise<number | null> {
  const db = await getDb();
  const startsSec = toSec(v.startsAt);
  const endsSec = toSec(v.endsAt);
  const nowSec = toSec(new Date());

  const rows = await db.all<{ id: number }>(sql`
    INSERT INTO bookings (
      code, customer_name, customer_phone, service_id,
      starts_at, ends_at, duration_min, price,
      status, notes, customer_booking_no, updated_at
    )
    SELECT
      ${v.code}, ${v.customerName}, ${v.customerPhone}, ${v.serviceId},
      ${startsSec}, ${endsSec}, ${v.durationMin}, ${v.price},
      'confirmed', ${v.notes}, ${v.customerBookingNo}, ${nowSec}
    WHERE NOT EXISTS (
      SELECT 1 FROM bookings
      WHERE starts_at < ${endsSec}
        AND ends_at > ${startsSec}
        AND status NOT IN (${sql.join(
          NON_BLOCKING.map((s) => sql`${s}`),
          sql`, `,
        )})
    )
    RETURNING id
  `);

  return rows[0]?.id ?? null;
}

/**
 * Detect SQLite UNIQUE constraint violation.
 * D1 error messages contain "UNIQUE constraint failed" — check message.
 */
function isUniqueViolation(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.message.includes("UNIQUE constraint failed");
}

// ─────────────────────────────────────────────────────────────
// Admin queries
// ─────────────────────────────────────────────────────────────

const BOOKING_STATUS_VALUES = [
  "pending",
  "confirmed",
  "completed",
  "cancelled",
  "no-show",
] as const;

export type BookingStatus = (typeof BOOKING_STATUS_VALUES)[number];

/** ใครยกเลิก (Migration 0003) — null = ยังไม่ยกเลิก / ยกเลิกก่อนมีการบันทึก */
export type CancelledBy = "customer" | "shop";

export interface AdminBookingListItem {
  id: number;
  code: string;
  customerName: string;
  customerPhone: string;
  serviceId: number;
  serviceName: string;
  startsAt: Date;
  endsAt: Date;
  durationMin: number;
  price: number;
  status: BookingStatus;
  notes: string | null;
  createdAt: Date;
  /** Migration 0003 */
  cancelledBy: CancelledBy | null;
  cancelledAt: Date | null;
  cancelReason: string | null;
  /** ลูกค้าเชื่อม LINE กับคิวนี้แล้ว (Day 40) */
  lineLinked: boolean;
  /** Migration 0004 — จองครั้งที่ (null = คิวก่อนมีคอลัมน์ ที่ backfill ไม่ได้) */
  customerBookingNo: number | null;
  /** Migration 0004 — ปิดบังชื่อ/เบอร์แล้ว (PDPA) */
  anonymizedAt: Date | null;
}

/**
 * ฟิลด์ที่หน้า admin ใช้ — ใช้ร่วมกันทุก query (list / byId / recent)
 * เพิ่มฟิลด์ที่นี่ที่เดียว ไม่ต้องตามแก้ 3 ที่
 */
const adminBookingFields = {
  id: bookings.id,
  code: bookings.code,
  customerName: bookings.customerName,
  customerPhone: bookings.customerPhone,
  serviceId: bookings.serviceId,
  serviceName: services.name,
  startsAt: bookings.startsAt,
  endsAt: bookings.endsAt,
  durationMin: bookings.durationMin,
  price: bookings.price,
  status: bookings.status,
  notes: bookings.notes,
  createdAt: bookings.createdAt,
  cancelledBy: bookings.cancelledBy,
  cancelledAt: bookings.cancelledAt,
  cancelReason: bookings.cancelReason,
  customerBookingNo: bookings.customerBookingNo,
  anonymizedAt: bookings.anonymizedAt,
  customerId: bookings.customerId,
};

/** แถวดิบจาก select(adminBookingFields) — ก่อนแปลงเป็น AdminBookingListItem */
type AdminBookingRow = Omit<
  AdminBookingListItem,
  "serviceName" | "status" | "cancelledBy" | "lineLinked"
> & {
  serviceName: string | null;
  status: string;
  cancelledBy: string | null;
  customerId: number | null;
};

function toAdminListItem(r: AdminBookingRow): AdminBookingListItem {
  const { customerId, ...rest } = r;
  return {
    ...rest,
    serviceName: r.serviceName ?? "(บริการที่ถูกลบ)",
    status: r.status as BookingStatus,
    cancelledBy: (r.cancelledBy as CancelledBy | null) ?? null,
    lineLinked: customerId !== null,
  };
}

export interface AdminBookingListResult {
  bookings: AdminBookingListItem[];
  meta: {
    total: number;
    page: number;
    pageSize: number;
    totalPages: number;
  };
}

/**
 * List bookings with filter + pagination.
 * All filters combinable — empty filter returns all bookings.
 *
 * Search: matches customerName / customerPhone / code (case-insensitive LIKE).
 * Date range: inclusive (dateFrom 00:00 → dateTo 23:59:59, Bangkok).
 */
export async function getBookingsWithFilter(
  filter: AdminBookingFilter,
): Promise<AdminBookingListResult> {
  const db = await getDb();

  // ─── Build WHERE conditions ───────────────────────────────
  const conditions = [];

  // Date range → convert Bangkok string to UTC boundaries
  if (filter.dateFrom) {
    const from = bangkokDateTimeToUtc(filter.dateFrom, "00:00");
    conditions.push(gte(bookings.startsAt, from));
  }
  if (filter.dateTo) {
    const to = bangkokDateTimeToUtc(filter.dateTo, "23:59");
    conditions.push(lte(bookings.startsAt, to));
  }

  // Status multi-select
  if (filter.status && filter.status.length > 0) {
    conditions.push(inArray(bookings.status, filter.status));
  }

  // Service filter
  if (filter.serviceId) {
    conditions.push(eq(bookings.serviceId, filter.serviceId));
  }

  // Search: name OR phone OR code (case-insensitive)
  if (filter.search) {
    const pattern = `%${filter.search}%`;
    conditions.push(
      or(
        like(bookings.customerName, pattern),
        like(bookings.customerPhone, pattern),
        like(bookings.code, pattern),
      )!,
    );
  }

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  // ─── Count total (for pagination meta) ────────────────────
  const [countRow] = await db
    .select({ total: count() })
    .from(bookings)
    .where(whereClause);

  const total = countRow?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / filter.pageSize));

  // ─── Query paginated data + join service name ─────────────
  const rows = await db
    .select(adminBookingFields)
    .from(bookings)
    .leftJoin(services, eq(bookings.serviceId, services.id))
    .where(whereClause)
    .orderBy(desc(bookings.createdAt)) // ← ใหม่: newest booking first
    .limit(filter.pageSize)
    .offset((filter.page - 1) * filter.pageSize);

  const items: AdminBookingListItem[] = rows.map(toAdminListItem);

  return {
    bookings: items,
    meta: {
      total,
      page: filter.page,
      pageSize: filter.pageSize,
      totalPages,
    },
  };
}

/**
 * Fetch single booking by numeric id — for admin detail view.
 * Returns null if not found.
 */
export async function getBookingById(
  id: number,
): Promise<AdminBookingListItem | null> {
  const db = await getDb();

  const [row] = await db
    .select(adminBookingFields)
    .from(bookings)
    .leftJoin(services, eq(bookings.serviceId, services.id))
    .where(eq(bookings.id, id))
    .limit(1);

  if (!row) return null;
  return toAdminListItem(row);
}

/**
 * Update booking status (หน้า admin — ร้านเป็นคนเปลี่ยน)
 * MVP: free change — no state machine enforcement.
 *
 * บันทึกการยกเลิก (Migration 0003):
 *   - เปลี่ยนเป็น cancelled (จากสถานะอื่น) → cancelledBy = "shop", cancelledAt = now
 *   - cancelled → cancelled (บันทึกซ้ำ)     → ไม่แตะ (ไม่ทับว่าลูกค้าเป็นคนยกเลิก)
 *   - cancelled → สถานะอื่น (เปิดคิวคืน)     → ล้างข้อมูลการยกเลิก + สาเหตุ
 *
 * @returns updated booking or null if not found
 */
export async function updateBookingStatus(
  id: number,
  status: BookingStatus,
): Promise<AdminBookingListItem | null> {
  const db = await getDb();

  const [current] = await db
    .select({ status: bookings.status })
    .from(bookings)
    .where(eq(bookings.id, id))
    .limit(1);
  if (!current) return null;

  const wasCancelled = current.status === "cancelled";
  const cancelFields =
    status === "cancelled"
      ? wasCancelled
        ? {}
        : { cancelledBy: "shop" as const, cancelledAt: new Date() }
      : wasCancelled
        ? { cancelledBy: null, cancelledAt: null, cancelReason: null }
        : {};

  const [updated] = await db
    .update(bookings)
    .set({ status, ...cancelFields })
    .where(eq(bookings.id, id))
    .returning({ id: bookings.id });

  if (!updated) return null;

  // Re-fetch with joined service name for consistent return shape
  return getBookingById(id);
}

// ─────────────────────────────────────────────────────────────
// Dashboard stats
// ─────────────────────────────────────────────────────────────

/**
 * Statuses ที่นับเป็น "รายได้คาดการณ์" — exclude cancelled + no-show.
 * confirmed = จองแล้ว, completed = รับบริการเสร็จ
 * label ใน UI: "รายได้คาดการณ์" (ไม่ใช่ "รายได้จริง")
 */
const REVENUE_STATUSES: BookingStatus[] = ["confirmed", "completed"];

export interface BookingStats {
  today: {
    count: number;
    revenue: number;
    upcomingCount: number; // confirmed + startsAt > now (in today range)
  };
  week: { count: number; revenue: number };
  month: { count: number; revenue: number };
}

/**
 * Aggregate booking stats for admin dashboard.
 *
 * - count/revenue: bookings with status IN (confirmed, completed) within [start, end)
 * - upcomingCount: today's confirmed bookings with startsAt still in the future
 *
 * Ranges align to Bangkok calendar (day/week/month).
 * Week = Monday-Sunday (ISO 8601).
 *
 * All queries run in parallel via Promise.all.
 */
export async function getBookingStats(): Promise<BookingStats> {
  const db = await getDb();
  const now = new Date();

  const todayRange = getBangkokDayRange(now);
  const weekRange = getBangkokWeekRange(now);
  const monthRange = getBangkokMonthRange(now);

  // Closure over db — reused in 4 parallel queries
  const aggregateInRange = (start: Date, end: Date) =>
    db
      .select({
        count: sql<number>`COUNT(*)`.as("count"),
        revenue: sql<number>`COALESCE(SUM(${bookings.price}), 0)`.as("revenue"),
      })
      .from(bookings)
      .where(
        and(
          inArray(bookings.status, REVENUE_STATUSES),
          gte(bookings.startsAt, start),
          lt(bookings.startsAt, end),
        ),
      )
      .then((rows) => ({
        count: Number(rows[0]?.count ?? 0),
        revenue: Number(rows[0]?.revenue ?? 0),
      }));

  const [todayAgg, weekAgg, monthAgg, upcomingRows] = await Promise.all([
    aggregateInRange(todayRange.start, todayRange.end),
    aggregateInRange(weekRange.start, weekRange.end),
    aggregateInRange(monthRange.start, monthRange.end),
    db
      .select({ count: sql<number>`COUNT(*)`.as("count") })
      .from(bookings)
      .where(
        and(
          eq(bookings.status, "confirmed"),
          gte(bookings.startsAt, now),
          lt(bookings.startsAt, todayRange.end),
        ),
      ),
  ]);

  return {
    today: {
      count: todayAgg.count,
      revenue: todayAgg.revenue,
      upcomingCount: Number(upcomingRows[0]?.count ?? 0),
    },
    week: weekAgg,
    month: monthAgg,
  };
}

/**
 * Fetch N most-recently-created bookings — for dashboard "recent activity" widget.
 * Sort by createdAt DESC (newest first).
 *
 * Note: sort key = createdAt (จองล่าสุด) ไม่ใช่ startsAt (บริการล่าสุด/ถัดไป).
 * ถ้าอยาก "upcoming" ใช้ getBookingsWithFilter สั่ง sort startsAt asc + status filter
 */
export async function getRecentBookings(
  limit: number = 5,
): Promise<AdminBookingListItem[]> {
  const db = await getDb();

  const rows = await db
    .select(adminBookingFields)
    .from(bookings)
    .leftJoin(services, eq(bookings.serviceId, services.id))
    .orderBy(desc(bookings.createdAt))
    .limit(limit);

  return rows.map(toAdminListItem);
}

// ─────────────────────────────────────────────────────────────
// Calendar helpers
// ─────────────────────────────────────────────────────────────

/**
 * Return set of Bangkok date strings (YYYY-MM-DD) ที่มี booking ในเดือนที่ระบุ.
 * ใช้กับ Calendar dots — react-day-picker modifiers รับ Date[] แต่ Set<string>
 * comparison เร็วกว่า + serialize ง่ายกว่าถ้าส่ง client
 *
 * @param year - 4-digit year, Bangkok calendar
 * @param month - 1-12 (JS convention: Date.getMonth() = 0-11, ตรงนี้ 1-indexed)
 * @returns Set<"YYYY-MM-DD"> — dates ที่มี booking status = confirmed/completed
 */
export async function getBookedDatesInMonth(
  year: number,
  month: number, //1-12
): Promise<Set<string>> {
  const db = await getDb();

  // Bangkok month range [1st 00:00, 1st next 00:00)
  // ใช้ getBangkokMonthRange แต่ต้อง feed date ที่อยู่ในเดือนที่ต้องการ
  // Construct via Bangkok "YYYY-MM-01" → UTC ก่อนใช้เป็น anchor
  const anchor = bangkokDateTimeToUtc(
    `${year}-${String(month).padStart(2, "0")}-01`,
    "00:00",
  );
  const range = getBangkokMonthRange(anchor);

  const rows = await db
    .select({
      startsAt: bookings.startsAt,
    })
    .from(bookings)
    .where(
      and(
        inArray(bookings.status, REVENUE_STATUSES),
        gte(bookings.startsAt, range.start),
        lt(bookings.startsAt, range.end),
      ),
    );

  // Convert each UTC Date → Bangkok "YYYY-MM-DD"
  const dates = new Set<string>();
  for (const row of rows) {
    dates.add(formatInTimeZone(row.startsAt, BANGKOK_TZ, "yyyy-MM-dd"));
  }
  return dates;
}
