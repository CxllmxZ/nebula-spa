import type { NextConfig } from "next";

/**
 * Day 46 — Security headers
 *
 * CSP ทำ 2 รอบ:
 *   รอบทดลอง (CSP_ENFORCE = false) → Report-Only: เตือนใน Console อย่างเดียว ไม่บล็อก
 *   รอบจริง  (CSP_ENFORCE = true)  → บล็อกจริง
 *
 * 'unsafe-inline' ใน script-src: Next App Router ฝัง inline script ทุกหน้า
 *   ทางเลี่ยงคือ nonce ซึ่งบังคับให้ทุกหน้าเป็น dynamic (เสีย static / CPU เพิ่ม) → ไม่คุ้มสำหรับร้านขนาดนี้
 *   ยังได้ประโยชน์: บล็อก script จาก domain แปลกปลอม + iframe + การฝังหน้าเราในเว็บอื่น
 */
const CSP_ENFORCE = true;

const isDev = process.env.NODE_ENV === "development";

const csp = [
  "default-src 'self'",
  // Turnstile script / dev ต้องใช้ eval (hot reload)
  `script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com https://static.line-scdn.net${isDev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  // รูปโปรไฟล์ LINE (การ์ดยืนยันตัวตนก่อนเชื่อม LINE)
  "img-src 'self' data: blob: https://profile.line-scdn.net https://*.line-scdn.net",
  "font-src 'self' data:",
  // LIFF SDK คุยกับ LINE + Turnstile
  "connect-src 'self' https://api.line.me https://access.line.me https://*.line-scdn.net https://challenges.cloudflare.com",
  // iframe ของ Turnstile
  "frame-src https://challenges.cloudflare.com",
  // ห้ามเว็บอื่นเอาหน้าเราไปฝังใน iframe (กัน clickjacking)
  "frame-ancestors 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

const nextConfig: NextConfig = {
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          {
            key: CSP_ENFORCE
              ? "Content-Security-Policy"
              : "Content-Security-Policy-Report-Only",
            value: csp,
          },
          // ทั้งหมดด้านล่าง = ปลอดภัยที่จะเปิดเลย
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },

          // ⚠️ ห้ามใส่ Permissions-Policy (Day 46)
          // header นี้ส่งต่อไปถึง iframe ของ Turnstile → Turnstile ล้มเหลว ("การตรวจสอบล้มเหลว")
          // ทดสอบแล้ว: ถอดตัวนี้ตัวเดียว → จองผ่านทุกครั้ง
          // เว็บไม่ใช้กล้อง/ไมค์/GPS อยู่แล้ว → ไม่ใส่ก็แทบไม่เสียอะไร
          /*{
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=(), payment=()",
          },*/
          {
            key: "Strict-Transport-Security",
            value: "max-age=31536000; includeSubDomains",
          },
        ],
      },
    ];
  },
};

export default nextConfig;
