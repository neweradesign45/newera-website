import { NextRequest, NextResponse } from "next/server";
import { Resend } from "resend";
import { EMAIL, BRAND_NAME } from "@/lib/constants";

const resendApiKey = process.env.RESEND_API_KEY;
const resend = resendApiKey ? new Resend(resendApiKey) : null;

const MAX_BODY_BYTES = 16 * 1024;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX_REQUESTS = 5;
const MAX_TRACKED_IPS = 1000;

const ALLOWED_HOSTNAMES = new Set([
  "neweraautomations.com",
  "www.neweraautomations.com",
]);

const rateLimit = new Map<string, number[]>();

function isAllowedOrigin(rawOrigin: string): boolean {
  if (!rawOrigin) return false;
  try {
    const parsed = new URL(rawOrigin);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return false;
    }
    if (ALLOWED_HOSTNAMES.has(parsed.hostname) && parsed.protocol === "https:") {
      return true;
    }
    if (
      process.env.NODE_ENV !== "production" &&
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function getClientIp(req: NextRequest): string {
  const realIp = req.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  return "unknown";
}

function checkRateLimit(ip: string): boolean {
  const now = Date.now();
  // Prune expired entries when map grows to avoid unbounded memory usage
  if (rateLimit.size >= MAX_TRACKED_IPS) {
    for (const [key, times] of rateLimit.entries()) {
      const fresh = times.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
      if (fresh.length === 0) {
        rateLimit.delete(key);
      } else {
        rateLimit.set(key, fresh);
      }
    }
    if (rateLimit.size >= MAX_TRACKED_IPS) {
      const oldestKey = rateLimit.keys().next().value;
      if (oldestKey) rateLimit.delete(oldestKey);
    }
  }

  const timestamps = rateLimit.get(ip) || [];
  const recentTimestamps = timestamps.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (recentTimestamps.length >= RATE_LIMIT_MAX_REQUESTS) {
    rateLimit.set(ip, recentTimestamps);
    return false;
  }
  recentTimestamps.push(now);
  rateLimit.set(ip, recentTimestamps);
  return true;
}

export async function OPTIONS(req: NextRequest) {
  const origin = req.headers.get("origin") || "";
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin",
  };
  if (isAllowedOrigin(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return new NextResponse(null, {
    status: 204,
    headers,
  });
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function stripCrlf(str: string): string {
  return str.replace(/[\r\n]+/g, " ").trim();
}

export async function POST(req: NextRequest) {
  try {
    const originHeader = req.headers.get("origin") || req.headers.get("referer") || "";
    if (!isAllowedOrigin(originHeader)) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const contentType = req.headers.get("content-type") || "";
    if (!contentType.toLowerCase().includes("application/json")) {
      return NextResponse.json({ error: "Unsupported Media Type" }, { status: 415 });
    }

    const contentLength = Number(req.headers.get("content-length") || 0);
    if (contentLength > MAX_BODY_BYTES) {
      return NextResponse.json({ error: "Payload too large" }, { status: 413 });
    }

    const ip = getClientIp(req);
    if (!checkRateLimit(ip)) {
      return NextResponse.json({ error: "Too many requests" }, { status: 429 });
    }

    const rawText = await req.text();
    if (Buffer.byteLength(rawText, "utf8") > MAX_BODY_BYTES) {
      return NextResponse.json({ error: "Payload too large" }, { status: 413 });
    }

    const body = JSON.parse(rawText) as {
      name?: string;
      email?: string;
      phone?: string;
      projectType?: string;
      message?: string;
      website?: string; // honeypot
    };

    // Silent drop if hidden honeypot field is filled by automated bots
    if (typeof body.website === "string" && body.website.trim().length > 0) {
      return NextResponse.json({ success: true });
    }

    const name = typeof body.name === "string" ? body.name.trim() : "";
    const email = typeof body.email === "string" ? body.email.trim() : "";
    const phone = typeof body.phone === "string" ? body.phone.trim() : "";
    const projectType = typeof body.projectType === "string" ? body.projectType.trim() : "";
    const message = typeof body.message === "string" ? body.message.trim() : "";

    if (!name || !email || !message) {
      return NextResponse.json(
        { error: "Missing required fields" },
        { status: 400 }
      );
    }

    if (
      name.length > 100 ||
      email.length > 254 ||
      phone.length > 32 ||
      projectType.length > 100 ||
      message.length > 5000
    ) {
      return NextResponse.json(
        { error: "Input length limit exceeded" },
        { status: 400 }
      );
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return NextResponse.json(
        { error: "Invalid email format" },
        { status: 400 }
      );
    }

    const safeName = escapeHtml(name);
    const safeEmail = escapeHtml(email);
    const safePhone = escapeHtml(phone || "—");
    const safeProjectType = escapeHtml(projectType || "—");
    const safeMessage = escapeHtml(message);
    const subjectLine = stripCrlf(`New Lead Transmission — ${name} (${projectType || "Custom"})`).slice(0, 180);

    if (resend) {
      const { data, error } = await resend.emails.send({
        from: `${BRAND_NAME} <onboarding@resend.dev>`,
        to: [EMAIL],
        replyTo: stripCrlf(email),
        subject: subjectLine,
        html: `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>New Intake Transmission</title>
</head>
<body style="margin:0;padding:0;background:#080808;color:#f0f0ef;font-family:system-ui,-apple-system,sans-serif;">
  <div style="max-width:600px;margin:0 auto;padding:48px 32px;">
    <p style="font-family:'Courier New',Courier,monospace;font-size:10px;letter-spacing:0.3em;color:#c93a2a;text-transform:uppercase;margin:0 0 16px;">✦ NEWERA AUTOMATIONS × INTAKE</p>
    <h1 style="font-size:42px;font-weight:bold;line-height:1.05;margin:0 0 28px;color:#ffffff;">
      New Lead<br/><span style="color:#c93a2a;">Transmission.</span>
    </h1>
    <div style="height:1px;background:linear-gradient(to right,#c93a2a,transparent);margin-bottom:40px;"></div>
    <table style="width:100%;border-collapse:collapse;">
      <tr>
        <td style="font-family:'Courier New',Courier,monospace;font-size:9px;letter-spacing:0.25em;color:rgba(255,255,255,0.4);text-transform:uppercase;padding-bottom:6px;white-space:nowrap;padding-right:28px;vertical-align:top;width:80px;">FROM</td>
        <td style="font-size:18px;padding-bottom:20px;border-bottom:1px solid rgba(255,255,255,0.08);color:#ffffff;">${safeName}</td>
      </tr>
      <tr><td colspan="2" style="height:20px;"></td></tr>
      <tr>
        <td style="font-family:'Courier New',Courier,monospace;font-size:9px;letter-spacing:0.25em;color:rgba(255,255,255,0.4);text-transform:uppercase;padding-bottom:6px;white-space:nowrap;padding-right:28px;vertical-align:top;">PHONE</td>
        <td style="font-size:18px;padding-bottom:20px;border-bottom:1px solid rgba(255,255,255,0.08);color:#ffffff;">${safePhone}</td>
      </tr>
      <tr><td colspan="2" style="height:20px;"></td></tr>
      <tr>
        <td style="font-family:'Courier New',Courier,monospace;font-size:9px;letter-spacing:0.25em;color:rgba(255,255,255,0.4);text-transform:uppercase;padding-bottom:6px;white-space:nowrap;padding-right:28px;vertical-align:top;">EMAIL</td>
        <td style="font-size:18px;padding-bottom:20px;border-bottom:1px solid rgba(255,255,255,0.08);">
          <a href="mailto:${safeEmail}" style="color:#c93a2a;text-decoration:none;">${safeEmail}</a>
        </td>
      </tr>
      <tr><td colspan="2" style="height:20px;"></td></tr>
      <tr>
        <td style="font-family:'Courier New',Courier,monospace;font-size:9px;letter-spacing:0.25em;color:rgba(255,255,255,0.4);text-transform:uppercase;padding-bottom:6px;white-space:nowrap;padding-right:28px;vertical-align:top;">TYPE</td>
        <td style="font-size:18px;padding-bottom:20px;border-bottom:1px solid rgba(255,255,255,0.08);color:#ffffff;">${safeProjectType}</td>
      </tr>
      <tr><td colspan="2" style="height:20px;"></td></tr>
      <tr>
        <td style="font-family:'Courier New',Courier,monospace;font-size:9px;letter-spacing:0.25em;color:rgba(255,255,255,0.4);text-transform:uppercase;padding-bottom:6px;white-space:nowrap;padding-right:28px;vertical-align:top;">MESSAGE</td>
        <td style="font-size:15px;line-height:1.75;color:rgba(255,255,255,0.85);white-space:pre-wrap;">${safeMessage}</td>
      </tr>
    </table>
    <div style="margin-top:48px;padding-top:20px;border-top:1px solid rgba(255,255,255,0.07);">
      <p style="font-family:'Courier New',Courier,monospace;font-size:9px;letter-spacing:0.25em;color:rgba(255,255,255,0.3);text-transform:uppercase;margin:0;">NEWERAAUTOMATIONS.COM</p>
    </div>
  </div>
</body>
</html>`,
      });

      if (error) {
        console.error("Resend dispatch failed");
        return NextResponse.json(
          { error: "Failed to send email" },
          { status: 500 }
        );
      }

      return NextResponse.json({ success: true, id: data?.id });
    }

    return NextResponse.json(
      { error: "Email service not configured" },
      { status: 503 }
    );
  } catch {
    return NextResponse.json(
      { error: "Invalid request" },
      { status: 400 }
    );
  }
}
