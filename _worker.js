const DEFAULT_ALLOWED_ORIGINS = ['https://khmer-move.pages.dev'];

function getCorsHeaders(request, env) {
  const origin = request?.headers?.get('Origin') || '';
  const configuredOrigin = env?.ALLOWED_ORIGIN || '';
  let allowOrigin = '*';
  if (configuredOrigin) {
    allowOrigin = configuredOrigin;
  } else if (origin && (DEFAULT_ALLOWED_ORIGINS.includes(origin) || origin.endsWith('.khmer-move.pages.dev') || origin.startsWith('http://localhost') || origin.startsWith('http://127.0.0.1'))) {
    allowOrigin = origin;
  }
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Telegram-Bot-Api-Secret-Token',
    'Content-Type': 'application/json',
  };
}

function normalizeBookingId(rawId) {
  return String(rawId || '').replace(/^#/, '').trim().toUpperCase();
}

// Keep ONLY Telegram-allowed secret token characters (A-Z, a-z, 0-9, _, -)
function sanitizeWebhookSecret(rawSecret) {
  return String(rawSecret || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 256);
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
let schemaChecked = false;

async function ensureD1Tables(db) {
  if (!db) return false;
  if (schemaChecked) return true;
  try {
    await db.batch([
      db.prepare(`CREATE TABLE IF NOT EXISTS bookings (
        id TEXT PRIMARY KEY,
        status TEXT DEFAULT 'pending_deposit',
        admin_text TEXT,
        driver_dispatch_text TEXT,
        driver_info TEXT DEFAULT '',
        driver_chat_id TEXT DEFAULT '',
        customer_name TEXT DEFAULT '',
        customer_phone TEXT DEFAULT '',
        pickup TEXT DEFAULT '',
        dropoff TEXT DEFAULT '',
        truck_code TEXT DEFAULT '',
        helpers INTEGER DEFAULT 0,
        booking_datetime TEXT DEFAULT '',
        total REAL DEFAULT 0,
        deposit15 REAL DEFAULT 0,
        balance85 REAL DEFAULT 0,
        map_link TEXT DEFAULT '',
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

    // Safe migration for existing tables created with older schema
    const extraCols = [
      "driver_chat_id TEXT DEFAULT ''",
      "customer_name TEXT DEFAULT ''",
      "customer_phone TEXT DEFAULT ''",
      "pickup TEXT DEFAULT ''",
      "dropoff TEXT DEFAULT ''",
      "truck_code TEXT DEFAULT ''",
      "helpers INTEGER DEFAULT 0",
      "booking_datetime TEXT DEFAULT ''",
      "total REAL DEFAULT 0",
      "deposit15 REAL DEFAULT 0",
      "balance85 REAL DEFAULT 0",
      "map_link TEXT DEFAULT ''",
    ];
    for (const colDef of extraCols) {
      try {
        await db.prepare(`ALTER TABLE bookings ADD COLUMN ${colDef}`).run();
      } catch (e) {
        // Ignore if column already exists
      }
    }

    schemaChecked = true;
    return true;
  } catch (e) {
    return false;
  }
}

async function saveBookingRecord(env, bookingId, adminText = '', driverDispatchText = '', details = null) {
  const cleanId = normalizeBookingId(bookingId);
  if (!cleanId) return;
  if (await ensureD1Tables(env.DB)) {
    try {
      const d = details || {};
      await env.DB.prepare(
        `INSERT INTO bookings (
           id, status, admin_text, driver_dispatch_text,
           customer_name, customer_phone, pickup, dropoff,
           truck_code, helpers, booking_datetime, total, deposit15, balance85, map_link, updated_at
         )
         VALUES (?1, 'pending_deposit', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
         ON CONFLICT(id) DO UPDATE SET
           admin_text = CASE WHEN ?2 != '' THEN ?2 ELSE bookings.admin_text END,
           driver_dispatch_text = CASE WHEN ?3 != '' THEN ?3 ELSE bookings.driver_dispatch_text END,
           customer_name = CASE WHEN ?4 != '' THEN ?4 ELSE bookings.customer_name END,
           customer_phone = CASE WHEN ?5 != '' THEN ?5 ELSE bookings.customer_phone END,
           pickup = CASE WHEN ?6 != '' THEN ?6 ELSE bookings.pickup END,
           dropoff = CASE WHEN ?7 != '' THEN ?7 ELSE bookings.dropoff END,
           truck_code = CASE WHEN ?8 != '' THEN ?8 ELSE bookings.truck_code END,
           helpers = CASE WHEN ?9 > 0 THEN ?9 ELSE bookings.helpers END,
           booking_datetime = CASE WHEN ?10 != '' THEN ?10 ELSE bookings.booking_datetime END,
           total = CASE WHEN ?11 > 0 THEN ?11 ELSE bookings.total END,
           deposit15 = CASE WHEN ?12 > 0 THEN ?12 ELSE bookings.deposit15 END,
           balance85 = CASE WHEN ?13 > 0 THEN ?13 ELSE bookings.balance85 END,
           map_link = CASE WHEN ?14 != '' THEN ?14 ELSE bookings.map_link END,
           updated_at = ?15`
      )
        .bind(
          cleanId,
          adminText,
          driverDispatchText,
          String(d.name || ''),
          String(d.phone || ''),
          String(d.pickup || ''),
          String(d.dropoff || ''),
          String(d.truckCode || ''),
          parseInt(d.helpers, 10) || 0,
          String(d.datetime || ''),
          Number(d.total) || 0,
          Number(d.deposit15) || 0,
          Number(d.balance85) || 0,
          String(d.mapLink || ''),
          new Date().toISOString()
        )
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

async function updateBookingStatusD1(env, bookingId, status, driverInfo = '', driverChatId = '') {
  const cleanId = normalizeBookingId(bookingId);
  if (!cleanId) return false;

  if (await ensureD1Tables(env.DB)) {
    try {
      await env.DB.prepare(
        `INSERT INTO bookings (id, status, driver_info, driver_chat_id, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(id) DO UPDATE SET
           status = ?2,
           driver_info = CASE WHEN ?3 != '' THEN ?3 ELSE bookings.driver_info END,
           driver_chat_id = CASE WHEN ?4 != '' THEN ?4 ELSE bookings.driver_chat_id END,
           updated_at = ?5`
      )
        .bind(cleanId, status, driverInfo, String(driverChatId || ''), new Date().toISOString())
        .run();
      return true;
    } catch (e) {}
  }
  return false;
}

// Structured AI OCR check on uploaded KHQR deposit receipt
async function checkSlipWithGemini(geminiKey, base64Photo, mimeType, expectedDeposit) {
  if (!geminiKey || !base64Photo) return '';
  try {
    const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash-preview:generateContent?key=${encodeURIComponent(geminiKey)}`;
    const prompt = `Inspect this Cambodian bank payment receipt (ABA/ACLEDA/KHQR). Extract the paid amount, currency (USD or KHR), transaction status, and compare with expected deposit $${expectedDeposit} USD (1 USD ≈ 4,100 KHR). Respond strictly in JSON: {"paidAmount": number, "currency": "USD"|"KHR"|"UNKNOWN", "isSuccess": boolean, "isAmountSufficient": boolean, "khmerSummary": "1 short Khmer sentence summarizing amount & match status"}.`;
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
        generationConfig: {
          responseMimeType: 'application/json',
          temperature: 0.1,
          maxOutputTokens: 180,
        },
      }),
    });
    if (!res.ok) return '';
    const data = await res.json();
    const raw = (data?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
    const parsed = JSON.parse(raw.replace(/```json|```/gi, '').trim());
    const flag = parsed.isSuccess && parsed.isAmountSufficient ? '✅' : '⚠️';
    return `🤖 AI ពិនិត្យវិក្កយបត្រ ${flag}៖ ${parsed.khmerSummary || `${parsed.paidAmount} ${parsed.currency}`}`;
  } catch (e) {
    return '';
  }
}

async function handleApiPost(request, env, corsHeaders) {
  try {
    const contentLength = parseInt(request.headers.get('content-length') || '0', 10);
    if (contentLength > 4_500_000) {
      return new Response(JSON.stringify({ ok: false, description: 'Payload too large' }), {
        status: 413,
        headers: corsHeaders,
      });
    }

    const body = await request.json();

    // Verify Telegram Webhook Secret Token if configured in Cloudflare Environment Variables
    const isTelegramUpdate = Boolean(body && (body.callback_query || body.message));
    const cleanSecret = sanitizeWebhookSecret(env.TELEGRAM_WEBHOOK_SECRET);
    if (isTelegramUpdate && cleanSecret) {
      const secretHeader = sanitizeWebhookSecret(request.headers.get('X-Telegram-Bot-Api-Secret-Token') || '');
      if (secretHeader !== cleanSecret) {
        return new Response(JSON.stringify({ ok: false, description: 'Unauthorized webhook' }), {
          status: 401,
          headers: corsHeaders,
        });
      }
    }

    // ========================================================================
    // A. TELEGRAM INLINE BUTTON CALLBACKS (Admin Approve / Driver Accept Step 3 & 4)
    // ========================================================================
    if (body && body.callback_query) {
      const cb = body.callback_query;
      const botToken = env.TELEGRAM_BOT_TOKEN;

      // Driver clicks Step 3 (Accept Job) or Step 4 (Completed)
      if (botToken && cb.data && (cb.data.startsWith('step3|') || cb.data.startsWith('step4|'))) {
        const [stepAction, rawId] = cb.data.split('|');
        const bookingId = normalizeBookingId(rawId);
        const driverUser = cb.from || {};
        const driverFullName = [driverUser.first_name, driverUser.last_name].filter(Boolean).join(' ').trim() || 'តៃកុងដៃគូ';
        const driverHandle = driverUser.username ? `@${driverUser.username}` : '';
        const driverDisplay = driverHandle ? `${driverFullName} (${driverHandle})` : driverFullName;
        const driverPersonalChatId = String(driverUser.id || '');

        const existingBooking = await getBookingRecord(env, bookingId);

        // Prevent another driver from hijacking an already-assigned job
        if (
          stepAction === 'step3' &&
          existingBooking &&
          existingBooking.driver_chat_id &&
          existingBooking.driver_chat_id !== driverPersonalChatId
        ) {
          await fetch(`https://api.telegram.org/bot${botToken}/answerCallbackQuery`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              callback_query_id: cb.id,
              text: `⚠️ ការងារ #${bookingId} មានតៃកុងផ្សេងទទួលរួចហើយ!`,
              show_alert: true,
            }),
          });
          return new Response(JSON.stringify({ ok: true }), { status: 200, headers: corsHeaders });
        }

        const newStatus = stepAction === 'step3' ? 'driver_assigned' : 'completed';
        const statusLabel =
          stepAction === 'step3'
            ? `🚛 Step 3: តៃកុង ${driverDisplay} កំពុងទៅលើកអីវ៉ាន់`
            : `🎉 Step 4: ដឹកជញ្ជូនជោគជ័យដោយ ${driverDisplay}`;
        const driverInfoText = `🚛 តៃកុង៖ ${driverDisplay}`;

        await Promise.all([
          fetch(`https://api.telegram.org/bot${botToken}/answerCallbackQuery`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              callback_query_id: cb.id,
              text: `${statusLabel} (#${bookingId})`,
              show_alert: false,
            }),
          }),
          updateBookingStatusD1(env, bookingId, newStatus, driverInfoText, driverPersonalChatId),
        ]);

        // Update group message buttons & notify Admin
        if (cb.message?.chat?.id && cb.message?.message_id) {
          const origText = cb.message.text || '';
          const updatedKeyboard =
            stepAction === 'step3'
              ? {
                  inline_keyboard: [
                    [{ text: `✅ ទទួលដោយ៖ ${driverDisplay}`, callback_data: 'noop' }],
                    [{ text: '🎉 ដឹកដល់គោលដៅជោគជ័យ (Step 4)', callback_data: `step4|${bookingId}` }],
                  ],
                }
              : {
                  inline_keyboard: [[{ text: `🎉 បានបញ្ចប់ការដឹកជញ្ជូន (${driverDisplay})`, callback_data: 'noop' }]],
                };

          await fetch(`https://api.telegram.org/bot${botToken}/editMessageText`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              chat_id: cb.message.chat.id,
              message_id: cb.message.message_id,
              text: origText,
              disable_web_page_preview: true,
              reply_markup: updatedKeyboard,
            }),
          });
        }

        // AUTO-DM Customer Private Phone & Map Link directly to the accepting driver
        if (stepAction === 'step3' && driverPersonalChatId && existingBooking) {
          const dmLines = [
            `✅ អ្នកបានទទួលការងារ #${bookingId} ដោយជោគជ័យ!`,
            '--------------------------------',
            existingBooking.customer_name ? `👤 ឈ្មោះភ្ញៀវ៖ ${existingBooking.customer_name}` : '',
            existingBooking.customer_phone ? `📞 លេខទូរស័ព្ទភ្ញៀវ៖ ${existingBooking.customer_phone}` : '📞 សូមឆាតសួរលេខភ្ញៀវពី Admin (@ChingToEz)',
            existingBooking.pickup ? `📍 ចំណុចលើក៖ ${existingBooking.pickup}` : '',
            existingBooking.dropoff ? `🏁 គោលដៅ៖ ${existingBooking.dropoff}` : '',
            existingBooking.booking_datetime ? `🕒 ម៉ោងណាត់៖ ${existingBooking.booking_datetime}` : '',
            existingBooking.balance85 ? `💵 ប្រាក់ប្រមូលពីភ្ញៀវពេលដល់ (85%)៖ $${Number(existingBooking.balance85).toFixed(2)}` : '',
            existingBooking.map_link ? `🗺️ ផែនទី៖ ${existingBooking.map_link}` : '',
            '--------------------------------',
            '💬 ប្រសិនបើភ្ញៀវផ្ញើសារក្នុងវេបសាយ Bot នឹងបញ្ជូនមកទីនេះដោយស្វ័យប្រវត្តិ។',
          ].filter(Boolean);

          await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              chat_id: driverPersonalChatId,
              text: dmLines.join('\n'),
              disable_web_page_preview: true,
            }),
          });
        }

        // Notify Admin Channel
        if (env.TELEGRAM_CHAT_ID) {
          await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              chat_id: env.TELEGRAM_CHAT_ID,
              text: `${statusLabel}\n🆔 Booking ID: #${bookingId}`,
            }),
          });
        }

        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: corsHeaders });
      }

      // Admin clicks Approve Deposit (Step 2 -> Verified & Dispatch to Driver Group)
      if (botToken && cb.data && cb.data.startsWith('approve|')) {
        const bookingId = normalizeBookingId(cb.data.split('|')[1] || '');
        await Promise.all([
          fetch(`https://api.telegram.org/bot${botToken}/answerCallbackQuery`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              callback_query_id: cb.id,
              text: `✅ បានផ្ទៀងផ្ទាត់ការកក់ #${bookingId} រួចរាល់!`,
              show_alert: false,
            }),
          }),
          updateBookingStatusD1(env, bookingId, 'verified'),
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
                      { text: '🚛 ទទួលការងារ / កំពុងទៅលើក (Step 3)', callback_data: `step3|${bookingId}` },
                      { text: '🎉 ដឹកដល់គោលដៅជោគជ័យ (Step 4)', callback_data: `step4|${bookingId}` },
                    ],
                  ],
                },
              }),
            });
          }
        }
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: corsHeaders });
    }

    // ========================================================================
    // B. HANDLE TELEGRAM INCOMING MESSAGE (Driver/Admin replies to [CHAT #KM-...])
    // ========================================================================
    if (body && body.message && body.message.text && !body.message.from?.is_bot) {
      const replyText = body.message.reply_to_message?.text || body.message.reply_to_message?.caption || '';
      const idMatch =
        replyText.match(/\[CHAT\s+#?(KM-[A-Z0-9]+)\]/i) ||
        body.message.text.match(/#(KM-[A-Z0-9]+)/i);
      if (idMatch) {
        const cleanMsg = body.message.text.replace(/#(KM-[A-Z0-9]+)/gi, '').trim() || body.message.text;
        await saveChatMessage(env, idMatch[1], 'driver', cleanMsg);
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: corsHeaders });
    }

    const action = body?.action;

    // ========================================================================
    // 0. SEND CHAT MESSAGE FROM ORDER TRACKER -> PRIVATE TELEGRAM RELAY
    // ========================================================================
    if (action === 'chat_send') {
      const bookingId = normalizeBookingId(body.bookingId);
      const rawMessage = String(body.message || '').trim();
      if (!bookingId || !rawMessage || bookingId === 'KM-268819') {
        return new Response(
          JSON.stringify({ ok: false, description: 'Invalid bookingId or empty message' }),
          { status: 400, headers: corsHeaders }
        );
      }

      const savedMsg = await saveChatMessage(env, bookingId, 'customer', rawMessage);
      const botToken = env.TELEGRAM_BOT_TOKEN;
      const savedBooking = await getBookingRecord(env, bookingId);

      // Route privately to the assigned driver if claimed; otherwise send to Admin (never public group)
      const targetChatId = savedBooking?.driver_chat_id || env.TELEGRAM_CHAT_ID;

      if (botToken && targetChatId) {
        await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: targetChatId,
            text: `💬 [CHAT #${bookingId}] អតិថិជនផ្ញើសារ៖\n"${savedMsg.message}"\n\n👉 ចុច Reply សារនេះ ដើម្បីឆ្លើយតបទៅអតិថិជនវិញ។`,
            disable_web_page_preview: true,
          }),
        });
      }

      return new Response(JSON.stringify({ ok: true, data: savedMsg }), { status: 200, headers: corsHeaders });
    }

    // ========================================================================
    // 1. SEND TEXT MESSAGE TO TELEGRAM & SAVE FULL BOOKING DETAILS IN D1
    // ========================================================================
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
        await saveBookingRecord(env, idMatch[1], text, body.driverDispatchText || '', body.orderDetails || null);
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

    // ========================================================================
    // 2. SEND RECEIPT PHOTO TO TELEGRAM (WITH STRUCTURED AI OCR PRE-CHECK)
    // ========================================================================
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

    // ========================================================================
    // 3. ANALYZE ROOM / CARGO IMAGE USING GEMINI AI
    // ========================================================================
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

      const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash-preview:generateContent?key=${encodeURIComponent(geminiKey)}`;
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
    const corsHeaders = getCorsHeaders(request, env);

    if (url.pathname === '/khmermove-api' || url.pathname === '/khmermove-api/') {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeaders });
      }
      if (request.method === 'GET') {
        // One-click Webhook Registration Route (registers URL + sanitized secret_token safely on server)
        if (url.searchParams.get('setup_webhook') === '1') {
          const botToken = env.TELEGRAM_BOT_TOKEN;
          if (!botToken) {
            return new Response(
              JSON.stringify({ ok: false, error: 'Missing TELEGRAM_BOT_TOKEN in Cloudflare Variables/Secrets' }),
              { status: 500, headers: corsHeaders }
            );
          }

          const webhookUrl = `${url.origin}/khmermove-api`;
          const cleanSecret = sanitizeWebhookSecret(env.TELEGRAM_WEBHOOK_SECRET);
          const payload = {
            url: webhookUrl,
            allowed_updates: ['message', 'callback_query'],
            drop_pending_updates: false,
          };
          if (cleanSecret) {
            payload.secret_token = cleanSecret;
          }

          const setRes = await fetch(`https://api.telegram.org/bot${botToken}/setWebhook`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          });
          const setData = await setRes.json();

          const infoRes = await fetch(`https://api.telegram.org/bot${botToken}/getWebhookInfo`);
          const infoData = await infoRes.json();

          return new Response(
            JSON.stringify(
              {
                ok: Boolean(setData.ok),
                registeredUrl: webhookUrl,
                secretTokenAttached: Boolean(cleanSecret),
                secretTokenLength: cleanSecret.length,
                telegramSetWebhookResult: setData,
                currentWebhookInfo: infoData?.result || null,
              },
              null,
              2
            ),
            { status: setData.ok ? 200 : 502, headers: corsHeaders }
          );
        }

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

          const orderPayload =
            dbRecord && dbRecord.pickup
              ? {
                  id: `#${dbRecord.id}`,
                  name: dbRecord.customer_name || '',
                  phone: dbRecord.customer_phone || '',
                  pickup: dbRecord.pickup || '',
                  dropoff: dbRecord.dropoff || '',
                  truckCode: dbRecord.truck_code || '1.25T',
                  helpers: dbRecord.helpers || 0,
                  datetime: dbRecord.booking_datetime || '',
                  total: Number(dbRecord.total) || 0,
                  deposit15: Number(dbRecord.deposit15) || 0,
                  balance85: Number(dbRecord.balance85) || 0,
                  status: currentStatus,
                  driverInfo: dbRecord.driver_info || '',
                }
              : null;

          return new Response(
            JSON.stringify({
              ok: true,
              found: Boolean(dbRecord),
              bookingId: cleanId,
              status: currentStatus,
              verified: isVerified,
              driverInfo: dbRecord?.driver_info || '',
              order: orderPayload,
            }),
            { status: 200, headers: corsHeaders }
          );
        }

        return new Response(
          JSON.stringify({
            ok: true,
            service: 'Khmer Move API Worker v2.1',
            keysConfigured: {
              GEMINI_API_KEY: Boolean(env.GEMINI_API_KEY),
              TELEGRAM_BOT_TOKEN: Boolean(env.TELEGRAM_BOT_TOKEN),
              TELEGRAM_CHAT_ID: Boolean(env.TELEGRAM_CHAT_ID),
              DRIVER_CHAT_ID: Boolean(env.DRIVER_CHAT_ID),
              TELEGRAM_WEBHOOK_SECRET: Boolean(env.TELEGRAM_WEBHOOK_SECRET),
              D1_DATABASE: Boolean(env.DB),
            },
          }),
          { status: 200, headers: corsHeaders }
        );
      }
      if (request.method === 'POST') {
        return handleApiPost(request, env, corsHeaders);
      }
    }

    return env.ASSETS.fetch(request);
  },
};
