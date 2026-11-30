const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json',
};

function normalizeBookingId(rawId) {
  return String(rawId || '').replace(/^#/, '').trim().toUpperCase();
}

// ============================================================================
// DATABASE HELPER (Supports Cloudflare D1 `env.DB` with automatic Webhook fallback)
// ============================================================================
async function ensureD1Tables(db) {
  if (!db) return false;
  try {
    await db.batch([
      db.prepare(`CREATE TABLE IF NOT EXISTS bookings (
        id TEXT PRIMARY KEY,
        status TEXT DEFAULT 'pending_deposit',
        admin_text TEXT,
        driver_dispatch_text TEXT,
        driver_info TEXT DEFAULT '',
        updated_at TEXT
      )`),
    ]);
    return true;
  } catch (e) {
    return false;
  }
}

async function saveBookingRecord(env, bookingId, adminText = '', driverDispatchText = '') {
  const cleanId = normalizeBookingId(bookingId);
  if (!cleanId) return;
  if (await ensureD1Tables(env.DB)) {
    try {
      await env.DB.prepare(
        `INSERT INTO bookings (id, status, admin_text, driver_dispatch_text, updated_at)
         VALUES (?1, 'pending_deposit', ?2, ?3, ?4)
         ON CONFLICT(id) DO UPDATE SET
           admin_text = CASE WHEN ?2 != '' THEN ?2 ELSE bookings.admin_text END,
           driver_dispatch_text = CASE WHEN ?3 != '' THEN ?3 ELSE bookings.driver_dispatch_text END,
           updated_at = ?4`
      )
        .bind(cleanId, adminText, driverDispatchText, new Date().toISOString())
        .run();
    } catch (e) {}
  }
}

async function getBookingRecord(env, bookingId) {
  const cleanId = normalizeBookingId(bookingId);
  if (!cleanId) return null;
  if (await ensureD1Tables(env.DB)) {
    try {
      const row = await env.DB.prepare(`SELECT * FROM bookings WHERE id = ?1`).bind(cleanId).first();
      if (row) return row;
    } catch (e) {}
  }
  return null;
}

async function getApprovedIdsFromWebhook(botToken) {
  try {
    const res = await fetch(`https://api.telegram.org/bot${botToken}/getWebhookInfo`);
    const info = await res.json();
    const webhookUrl = info?.result?.url || '';
    if (!webhookUrl) return [];
    const parsed = new URL(webhookUrl);
    const approvedParam = parsed.searchParams.get('approved') || '';
    return approvedParam
      .split(',')
      .map((s) => normalizeBookingId(s))
      .filter(Boolean);
  } catch (e) {
    return [];
  }
}

async function markBookingApproved(env, baseApiUrl, bookingId) {
  const cleanId = normalizeBookingId(bookingId);
  if (!cleanId) return;

  // 1. Update D1 Database if bound
  if (await ensureD1Tables(env.DB)) {
    try {
      await env.DB.prepare(
        `INSERT INTO bookings (id, status, updated_at)
         VALUES (?1, 'verified', ?2)
         ON CONFLICT(id) DO UPDATE SET status = 'verified', updated_at = ?2`
      )
        .bind(cleanId, new Date().toISOString())
        .run();
    } catch (e) {}
  }

  // 2. Also update Telegram Webhook state so it works even without D1 bound
  const botToken = env.TELEGRAM_BOT_TOKEN;
  if (botToken) {
    const currentList = await getApprovedIdsFromWebhook(botToken);
    const nextList = [cleanId, ...currentList.filter((id) => id !== cleanId)].slice(0, 30);
    const nextWebhookUrl = `${baseApiUrl}?approved=${encodeURIComponent(nextList.join(','))}`;
    await fetch(`https://api.telegram.org/bot${botToken}/setWebhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: nextWebhookUrl }),
    });
  }
}

// Optional AI OCR check on uploaded KHQR deposit receipt
async function checkSlipWithGemini(geminiKey, base64Photo, mimeType, expectedDeposit) {
  if (!geminiKey || !base64Photo) return '';
  try {
    const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(geminiKey)}`;
    const prompt = `Read this bank payment receipt screenshot (ABA/ACLEDA/KHQR in Cambodia). Extract the paid amount, currency (USD or KHR), and transaction status. Expected deposit is $${expectedDeposit}. Reply in 1 short Khmer line starting with "🤖 AI ពិនិត្យវិក្កយបត្រ៖ ".`;
    const res = await fetch(geminiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              { text: prompt },
              { inlineData: { mimeType: mimeType || 'image/jpeg', data: base64Photo } },
            ],
          },
        ],
        generationConfig: { temperature: 0.1, maxOutputTokens: 120 },
      }),
    });
    if (!res.ok) return '';
    const data = await res.json();
    return (data?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
  } catch (e) {
    return '';
  }
}

async function handleApiPost(request, env, baseApiUrl) {
  try {
    const body = await request.json();

    // Handle Telegram Inline Button Callback (Admin clicks Approve)
    if (body && body.callback_query) {
      const cb = body.callback_query;
      const botToken = env.TELEGRAM_BOT_TOKEN;
      if (botToken && cb.data && cb.data.startsWith('approve|')) {
        const bookingId = (cb.data.split('|')[1] || '').trim();
        await Promise.all([
          fetch(`https://api.telegram.org/bot${botToken}/answerCallbackQuery`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              callback_query_id: cb.id,
              text: `✅ បានផ្ទៀងផ្ទាត់ការកក់ ${bookingId} រួចរាល់!`,
              show_alert: false,
            }),
          }),
          markBookingApproved(env, baseApiUrl, bookingId),
        ]);

        const origCaption = cb.message?.caption || '';
        if (cb.message?.chat?.id && cb.message?.message_id) {
          await fetch(`https://api.telegram.org/bot${botToken}/editMessageCaption`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              chat_id: cb.message.chat.id,
              message_id: cb.message.message_id,
              caption: origCaption.replace('(PENDING)', '(VERIFIED ✅)'),
              reply_markup: { inline_keyboard: [] },
            }),
          });
        }

        // Auto-dispatch job card to Driver Group/Channel if DRIVER_CHAT_ID is configured
        const driverChatId = env.DRIVER_CHAT_ID;
        if (driverChatId) {
          const saved = await getBookingRecord(env, bookingId);
          let dispatchText = saved?.driver_dispatch_text || '';
          if (!dispatchText && origCaption.includes('------------------')) {
            const parts = origCaption.split('------------------');
            if (parts.length > 1) {
              dispatchText = parts.slice(1).join('------------------').trim();
            }
          }
          if (dispatchText) {
            await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                chat_id: driverChatId,
                text: dispatchText,
                disable_web_page_preview: true,
              }),
            });
          }
        }
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: corsHeaders });
    }

    const action = body?.action;

    // 1. Send Text Message to Telegram & Save Booking in D1
    if (action === 'send_message') {
      const botToken = env.TELEGRAM_BOT_TOKEN;
      const chatId = env.TELEGRAM_CHAT_ID;
      if (!botToken || !chatId) {
        return new Response(
          JSON.stringify({ ok: false, description: 'Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID in Cloudflare settings' }),
          { status: 500, headers: corsHeaders }
        );
      }

      const text = body.text || '';
      const idMatch = text.match(/#(KM-[A-Z0-9]+)/i);
      if (idMatch) {
        await saveBookingRecord(env, idMatch[1], text, body.driverDispatchText || '');
      }

      const tgRes = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text,
          disable_web_page_preview: true,
        }),
      });
      const tgData = await tgRes.json();
      return new Response(JSON.stringify(tgData), { status: tgRes.ok ? 200 : 502, headers: corsHeaders });
    }

    // 2. Send Receipt Photo to Telegram (with AI OCR pre-check)
    if (action === 'send_photo') {
      const botToken = env.TELEGRAM_BOT_TOKEN;
      const chatId = env.TELEGRAM_CHAT_ID;
      if (!botToken || !chatId) {
        return new Response(
          JSON.stringify({ ok: false, description: 'Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID in Cloudflare settings' }),
          { status: 500, headers: corsHeaders }
        );
      }

      const base64Data = body.base64Photo || '';
      const mimeType = body.mimeType || 'image/jpeg';
      const fileName = body.fileName || 'slip.jpg';

      if (body.bookingId) {
        await saveBookingRecord(env, body.bookingId, '', body.driverDispatchText || '');
      }

      // Run AI Slip OCR check in parallel with binary conversion
      const aiNote = await checkSlipWithGemini(env.GEMINI_API_KEY, base64Data, mimeType, body.expectedDeposit || '');

      const binaryStr = atob(base64Data);
      const len = binaryStr.length;
      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        bytes[i] = binaryStr.charCodeAt(i);
      }
      const photoBlob = new Blob([bytes], { type: mimeType });

      let finalCaption = body.caption || '';
      if (aiNote) {
        finalCaption = `${finalCaption}
${aiNote}`;
      }

      const formData = new FormData();
      formData.append('chat_id', chatId);
      formData.append('photo', photoBlob, fileName);
      if (finalCaption) {
        formData.append('caption', finalCaption.slice(0, 1024));
      }
      if (body.replyMarkup) {
        formData.append('reply_markup', JSON.stringify(body.replyMarkup));
      }

      const tgRes = await fetch(`https://api.telegram.org/bot${botToken}/sendPhoto`, {
        method: 'POST',
        body: formData,
      });
      const tgData = await tgRes.json();
      return new Response(JSON.stringify(tgData), { status: tgRes.ok ? 200 : 502, headers: corsHeaders });
    }

    // 3. Analyze Room / Cargo Image using Gemini AI
    if (action === 'analyze_image') {
      const geminiKey = env.GEMINI_API_KEY;
      if (!geminiKey) {
        return new Response(
          JSON.stringify({ error: 'Missing GEMINI_API_KEY in Cloudflare settings' }),
          { status: 500, headers: corsHeaders }
        );
      }

      const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(geminiKey)}`;
      const geminiPayload = {
        contents: [
          {
            parts: [
              { text: body.prompt || 'Analyze this cargo image and recommend truck size.' },
              {
                inlineData: {
                  mimeType: body.mimeType || 'image/jpeg',
                  data: body.base64Data || '',
                },
              },
            ],
          },
        ],
        generationConfig: {
          responseMimeType: 'application/json',
          temperature: 0.2,
        },
      };

      const gRes = await fetch(geminiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(geminiPayload),
      });

      if (!gRes.ok) {
        const errText = await gRes.text();
        return new Response(JSON.stringify({ error: errText }), { status: 502, headers: corsHeaders });
      }

      const gData = await gRes.json();
      const rawText = gData?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
      const cleaned = rawText.replace(/```json|```/g, '').trim();
      const parsed = JSON.parse(cleaned);

      return new Response(JSON.stringify(parsed), { status: 200, headers: corsHeaders });
    }

    return new Response(JSON.stringify({ ok: false, description: 'Unknown action' }), {
      status: 400,
      headers: corsHeaders,
    });
  } catch (err) {
    return new Response(JSON.stringify({ ok: false, description: err.message || 'Server error' }), {
      status: 500,
      headers: corsHeaders,
    });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const baseApiUrl = `${url.origin}/khmermove-api`;

    if (url.pathname === '/khmermove-api' || url.pathname === '/khmermove-api/') {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeaders });
      }
      if (request.method === 'GET') {
        const checkId = url.searchParams.get('check');
        if (checkId) {
          const cleanId = normalizeBookingId(checkId);
          const dbRecord = await getBookingRecord(env, cleanId);
          const approvedList = env.TELEGRAM_BOT_TOKEN
            ? await getApprovedIdsFromWebhook(env.TELEGRAM_BOT_TOKEN)
            : [];
          const isVerified = (dbRecord && dbRecord.status === 'verified') || approvedList.includes(cleanId);
          return new Response(
            JSON.stringify({
              ok: true,
              bookingId: cleanId,
              verified: isVerified,
              driverInfo: dbRecord?.driver_info || '',
            }),
            { status: 200, headers: corsHeaders }
          );
        }

        return new Response(
          JSON.stringify({
            ok: true,
            service: 'Khmer Move API Worker',
            keysConfigured: {
              GEMINI_API_KEY: Boolean(env.GEMINI_API_KEY),
              TELEGRAM_BOT_TOKEN: Boolean(env.TELEGRAM_BOT_TOKEN),
              TELEGRAM_CHAT_ID: Boolean(env.TELEGRAM_CHAT_ID),
              DRIVER_CHAT_ID: Boolean(env.DRIVER_CHAT_ID),
              D1_DATABASE: Boolean(env.DB),
            },
          }),
          { status: 200, headers: corsHeaders }
        );
      }
      if (request.method === 'POST') {
        return handleApiPost(request, env, baseApiUrl);
      }
    }

    return env.ASSETS.fetch(request);
  },
};
