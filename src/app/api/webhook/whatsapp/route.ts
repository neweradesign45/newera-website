import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';

const N8N_TARGET =
  process.env.N8N_WHATSAPP_WEBHOOK_URL ||
  'https://newera-n8n.onrender.com/webhook/whatsapp';
const MAX_PAYLOAD_BYTES = 64 * 1024;

function timingSafeMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifyMetaSignature(rawBody: string, signatureHeader: string | null, appSecret: string): boolean {
  if (!signatureHeader || !signatureHeader.startsWith('sha256=')) {
    return false;
  }
  const providedHex = signatureHeader.slice('sha256='.length).trim();
  const expectedHex = crypto
    .createHmac('sha256', appSecret)
    .update(rawBody, 'utf8')
    .digest('hex');

  return timingSafeMatch(providedHex, expectedHex);
}

export async function GET(request: NextRequest) {
  const verifyToken = process.env.WHATSAPP_VERIFY_TOKEN;
  if (!verifyToken) {
    return new NextResponse('Webhook verification not configured', { status: 503 });
  }

  const searchParams = request.nextUrl.searchParams;
  const mode = searchParams.get('hub.mode');
  const token = searchParams.get('hub.verify_token');
  const challenge = searchParams.get('hub.challenge');

  if (
    mode === 'subscribe' &&
    typeof token === 'string' &&
    typeof challenge === 'string' &&
    challenge.length <= 256 &&
    timingSafeMatch(token, verifyToken)
  ) {
    return new NextResponse(challenge, {
      status: 200,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
  }

  return new NextResponse('Forbidden', { status: 403 });
}

export async function POST(request: NextRequest) {
  try {
    // Fail closed unless Meta App Secret is configured in server environment
    const appSecret = process.env.WHATSAPP_APP_SECRET;
    if (!appSecret) {
      return NextResponse.json(
        { error: 'Webhook endpoint disabled until WHATSAPP_APP_SECRET is configured' },
        { status: 503 }
      );
    }

    const contentType = request.headers.get('content-type') || '';
    if (!contentType.toLowerCase().includes('application/json')) {
      return NextResponse.json({ error: 'Unsupported Media Type' }, { status: 415 });
    }

    const contentLength = Number(request.headers.get('content-length') || 0);
    if (contentLength > MAX_PAYLOAD_BYTES) {
      return NextResponse.json({ error: 'Payload too large' }, { status: 413 });
    }

    const rawBody = await request.text();
    if (Buffer.byteLength(rawBody, 'utf8') > MAX_PAYLOAD_BYTES) {
      return NextResponse.json({ error: 'Payload too large' }, { status: 413 });
    }

    const signature = request.headers.get('x-hub-signature-256');
    if (!verifyMetaSignature(rawBody, signature, appSecret)) {
      return NextResponse.json({ error: 'Invalid signature' }, { status: 401 });
    }

    const body = JSON.parse(rawBody) as {
      object?: string;
      entry?: Array<{
        changes?: Array<{
          value?: {
            messages?: Array<{ type?: string }>;
          };
        }>;
      }>;
    };

    if (body?.object !== 'whatsapp_business_account') {
      return NextResponse.json({ error: 'Invalid webhook object' }, { status: 400 });
    }

    // Filter out delivery/read status callbacks so junk webhooks never bloat n8n
    const firstMsg = body.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
    if (!firstMsg || firstMsg.type === 'reaction' || firstMsg.type === 'system') {
      return new NextResponse('EVENT_RECEIVED', { status: 200 });
    }

    // Forward verified payload to n8n with strict timeout
    fetch(N8N_TARGET, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: rawBody,
      signal: AbortSignal.timeout(5000),
    }).catch((err) => {
      console.error('[WhatsApp Webhook] Forwarding to n8n failed:', err instanceof Error ? err.message : 'Unknown error');
    });

    return new NextResponse('EVENT_RECEIVED', { status: 200 });
  } catch (error) {
    console.error('[WhatsApp Webhook] Invalid request:', error instanceof Error ? error.message : 'Unknown error');
    return NextResponse.json({ error: 'Bad Request' }, { status: 400 });
  }
}
