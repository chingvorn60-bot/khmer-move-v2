const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json',
};

function normalizeBookingId(rawId) {
  return String(rawId || '').replace(/^#/, '').trim().toUpperCase();
}

// Mask phone numbers (Cambodia formats & 8-12 digit sequences) to prevent off-platform bypass
function sanitizeChatText(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return '';
  return text
    .replace(/(?:\+?855|0)\s*[1-9]\d[\s.-]?\d{2,3}[\s.-]?\d{3,4}/g, '[លាក់លេខការពារសុវត្ថិភាព]')
    .replace(/\b\d{8,12}\b/g, '[លាក់លេខការពារសុវត្ថិភាព]');
}

// ============================================================================
// DATABASE HELPER (Cloudflare D1 `env.DB`)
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
      db.prepare(`CREATE TABLE IF NOT EXISTS chat_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        booking_id TEXT NOT NULL,
        sender TEXT NOT NULL,
        message TEXT NOT NULL,
        created_at TEXT NOT NULL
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

async function saveChatMessage(env, bookingId, sender, message) {
  const cleanId = normalizeBookingId(bookingId);
  const safeMsg = sanitizeChatText(message).slice(0, 1000);
  if (!cleanId || !safeMsg) return null;
  const createdAt = new Date().toISOString();

  if (await ensureD1Tables(env.DB)) {
    try {
      await saveBookingRecord(env, cleanId);
      await env.DB.prepare(
        `INSERT INTO chat_messages (booking_id, sender, message, created_at)
         VALUES (?1, ?2, ?3, ?4)`
      )
        .bind(cleanId, sender, safeMsg, createdAt)
        .run();
    } catch (e) {}
  }

  return { booking_id: cleanId, sender, message: safeMsg, created_at: createdAt };
}

async function getChatMessages(env, bookingId) {
  const cleanId = normalizeBookingId(bookingId);
  if (!cleanId || !(await ensureD1Tables(env.DB))) return [];
  try {
    const res = await env.DB.prepare(
      `SELECT id, booking_id, sender, message, created_at
       FROM chat_messages
       WHERE booking_id = ?1
       ORDER BY id ASC
       LIMIT 100`
    )
      .bind(cleanId)
      .all();
    return res?.results || [];
  } catch (e) {
    return [];
  }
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

async function updateBookingStatusD1(env, bookingId, status, driverInfo = '') {
  const cleanId = normalizeBookingId(bookingId);
  if (!cleanId) return false;

  if (await ensureD1Tables(env.DB)) {
    try {
      await env.DB.prepare(
        `INSERT INTO bookings (id, status, driver_info, updated_at)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(id) DO UPDATE SET
           status = ?2,
           driver_info = CASE WHEN ?3 != '' THEN ?3 ELSE bookings.driver_info END,
           updated_at = ?4`
      )
        .bind(cleanId, status, driverInfo, new Date().toISOString())
        .run();
      return true;
    } catch (e) {}
  }
  return false;
}

async function markBookingApproved(env, baseApiUrl, bookingId) {
  await updateBookingStatusD1(env, bookingId, 'verified');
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
      if (botToken && cb.data && (cb.data.startsWith('step3|') || cb.data.startsWith('step4|'))) {
        const [stepAction, rawId] = cb.data.split('|');
        const bookingId = normalizeBookingId(rawId);
        const newStatus = stepAction === 'step3' ? 'driver_assigned' : 'completed';
        const statusLabel = stepAction === 'step3' ? '🚛 Step 3: តៃកុងកំពុងទៅលើកអីវ៉ាន់' : '🎉 Step 4: ដឹកជញ្ជូនជោគជ័យ';
        await Promise.all([
          fetch(`https://api.telegram.org/bot${botToken}/answerCallbackQuery`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              callback_query_id: cb.id,
              text: `${statusLabel} (${bookingId})`,
              show_alert: false,
            }),
          }),
          updateBookingStatusD1(env, bookingId, newStatus),
        ]);
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: corsHeaders });
      }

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
            const cleanId = normalizeBookingId(bookingId);
            await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                chat_id: driverChatId,
                text: dispatchText,
                disable_web_page_preview: true,
                reply_markup: {
                  inline_keyboard: [
                    [
                      { text: '🚛 ទទួលការងារ / កំពុងទៅលើក (Step 3)', callback_data: `step3|${cleanId}` },
                      { text: '🎉 ដឹកដល់គោលដៅជោគជ័យ (Step 4)', callback_data: `step4|${cleanId}` }
                    ]
                  ]
                }
              }),
            });
          }
        }
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: corsHeaders });
    }

    // Handle Telegram incoming message (Driver replies to a [CHAT #KM-...] message)
    if (body && body.message && body.message.text && !body.message.from?.is_bot) {
      const replyText = body.message.reply_to_message?.text || body.message.reply_to_message?.caption || '';
      const idMatch = replyText.match(/\[CHAT\s+#?(KM-[A-Z0-9]+)\]/i) || body.message.text.match(/#(KM-[A-Z0-9]+)/i);
      if (idMatch) {
        await saveChatMessage(env, idMatch[1], 'driver', body.message.text);
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: corsHeaders });
    }

    const action = body?.action;

    // 0. Send Chat Message from Order Tracker -> Telegram Relay
    if (action === 'chat_send') {
      const bookingId = normalizeBookingId(body.bookingId);
      const rawMessage = String(body.message || '').trim();
      if (!bookingId || !rawMessage) {
        return new Response(
          JSON.stringify({ ok: false, description: 'Missing bookingId or message' }),
          { status: 400, headers: corsHeaders }
        );
      }

      const savedMsg = await saveChatMessage(env, bookingId, 'customer', rawMessage);
      const botToken = env.TELEGRAM_BOT_TOKEN;
      const relayChatId = env.DRIVER_CHAT_ID || env.TELEGRAM_CHAT_ID;

      if (botToken && relayChatId) {
        await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: relayChatId,
            text: `💬 [CHAT #${bookingId}] អតិថិជនផ្ញើសារ៖\n"${savedMsg.message}"\n\n👉 ចុច Reply សារនេះ ដើម្បីឆ្លើយតបទៅអតិថិជនវិញ។`,
            disable_web_page_preview: true,
          }),
        });
      }

      return new Response(JSON.stringify({ ok: true, data: savedMsg }), { status: 200, headers: corsHeaders });
    }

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
        finalCaption = `${finalCaption}\n${aiNote}`;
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
          JSON.stringify({ ok: false, error: 'Missing GEMINI_API_KEY in Cloudflare settings' }),
          { status: 500, headers: corsHeaders }
        );
      }

      if (!body.base64Data) {
        return new Response(
          JSON.stringify({ ok: false, error: 'No image data received' }),
          { status: 400, headers: corsHeaders }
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
                  data: body.base64Data,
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
        return new Response(JSON.stringify({ ok: false, error: errText }), { status: 502, headers: corsHeaders });
      }

      const gData = await gRes.json();
      const rawText = gData?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
      const cleaned = rawText.replace(/```json|```/gi, '').trim();
      let parsed = {};
      try {
        parsed = JSON.parse(cleaned);
      } catch (e) {
        const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          parsed = JSON.parse(jsonMatch[0]);
        } else {
          throw new Error('Invalid JSON returned by Gemini AI');
        }
      }

      const validTrucks = ['1.25T', '2.5T', '3.5T', '5T'];
      const truckSize = validTrucks.includes(parsed.truckSize) ? parsed.truckSize : '1.25T';
      const helpers = Math.min(6, Math.max(1, parseInt(parsed.helpers, 10) || 2));

      return new Response(
        JSON.stringify({
          ok: true,
          truckSize,
          helpers,
          itemsSummary: parsed.itemsSummary || '',
          reason: parsed.reason || '',
        }),
        { status: 200, headers: corsHeaders }
      );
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
        const chatBookingId = url.searchParams.get('chat');
        if (chatBookingId) {
          const cleanId = normalizeBookingId(chatBookingId);
          const messages = await getChatMessages(env, cleanId);
          return new Response(
            JSON.stringify({ ok: true, bookingId: cleanId, messages }),
            { status: 200, headers: corsHeaders }
          );
        }

        const checkId = url.searchParams.get('check');
        if (checkId) {
          const cleanId = normalizeBookingId(checkId);
          const dbRecord = await getBookingRecord(env, cleanId);
          const currentStatus = dbRecord?.status || 'pending_deposit';
          const isVerified = ['verified', 'driver_assigned', 'completed'].includes(currentStatus);
          return new Response(
            JSON.stringify({
              ok: true,
              bookingId: cleanId,
              status: currentStatus,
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
