import { initAuth } from "@/lib/auth";

/**
 * Better Auth catch-all — /api/auth/*
 *
 * Day 44 (security): ปิดสมัครสาธารณะ
 *   สร้างบัญชีได้ทางเดียว: admin → POST /api/admin/users (requireRole admin)
 *   route นั้นเรียก auth.api.signUpEmail ฝั่ง server → ไม่ผ่านไฟล์นี้ → ไม่โดนบล็อก
 */
function isBlocked(request: Request): boolean {
  let path: string;
  try {
    path = decodeURIComponent(new URL(request.url).pathname).toLowerCase();
  } catch {
    return true; // path แปลก (decode ไม่ได้) → ปฏิเสธไว้ก่อน
  }
  return path.includes("/sign-up");
}

const notFound = () =>
  new Response(JSON.stringify({ error: "Not found" }), {
    status: 404,
    headers: { "Content-Type": "application/json" },
  });

export async function POST(request: Request) {
  if (isBlocked(request)) return notFound();
  const auth = await initAuth(request);
  return auth.handler(request);
}

export async function GET(request: Request) {
  if (isBlocked(request)) return notFound();
  const auth = await initAuth(request);
  return auth.handler(request);
}
