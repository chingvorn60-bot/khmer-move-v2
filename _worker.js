const DEFAULT_ALLOWED_ORIGINS = ['https://khmer-move.pages.dev'];

const LOCAL_TRUCK_RATES = { '1.25T': 20, '2.5T': 35, '3.5T': 55, '5T': 85 };
const EXTRA_KM_RATES = { '1.25T': 0.8, '2.5T': 1.2, '3.5T': 1.6, '5T': 2.2 };
const PROVINCIAL_RATES = {
  siem_reap: { '1.25T': 130, '2.5T': 185, '3.5T': 240, '5T': 320 },
  sihanoukville: { '1.25T': 110, '2.5T': 160, '3.5T': 210, '5T': 280 },
  battambang: { '1.25T': 125, '2.5T': 175, '3.5T': 230, '5T': 300 },
  kampot_kep: { '1.25T': 85, '2.5T': 125, '3.5T': 165, '5T': 220 },
  kampong_cham: { '1.25T': 75, '2.5T': 110, '3.5T': 145, '5T': 195 },
  poipet_bmc: { '1.25T': 155, '2.5T': 215, '3.5T': 275, '5T': 360 },
  svay_rieng: { '1.25T': 90, '2.5T': 130, '3.5T': 175, '5T': 235 },
};
const FLOOR_SURCHARGES = { ground: 0, stairs_2_3: 5, stairs_4_plus: 10 };
const PROMO_CODES = {
  KM10: { type: 'percent', value: 10 },
  FIRST15: { type: 'percent', value: 15 },
  SAVE5: { type: 'fixed', value: 5 },
};

const GEMINI_MODELS = ['gemini-3-flash-preview', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'];

function getCorsHeaders(request, env) {
  const origin = request?.headers?.get('Origin') || '';
  const configuredOrigin = env?.ALLOWED_ORIGIN || '';
  let allowOrigin = configuredOrigin || DEFAULT_ALLOWED_ORIGINS[0];

  if (!configuredOrigin && origin) {
    if (
      DEFAULT_ALLOWED_ORIGINS.includes(origin) ||
      origin.endsWith('.khmer-move.pages.dev') ||
      origin.startsWith('http://localhost') ||
      origin.startsWith('http://127.0.0.1')
    ) {
      allowOrigin = origin;
    }
  }

  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Telegram-Bot-Api-Secret-Token',
    'Vary': 'Origin',
    'Content-Type': 'application/json',
  };
}

function normalizeBookingId(rawId) {
  return String(rawId || '').replace(/^#/, '').trim().toUpperCase();
}

function normalizePhone(rawPhone) {
  return String(rawPhone || '').replace(/[^0-9+]/g, '').trim();
}

function maskPhone(rawPhone) {
  const clean = normalizePhone(rawPhone);
  if (!clean) return '';
  if (clean.length <= 5) return '***';
  return `${clean.slice(0, 3)}***${clean.slice(-3)}`;
}

function maskName(rawName) {
  const name = String(rawName || '').trim();
  if (!name) return '';
  if (name.length <= 2) return `${name[0]}*`;
  return `${name[0]}***${name[name.length - 1]}`;
}

function sanitizeWebhookSecret(rawSecret) {
  return String(rawSecret || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 256);
}

function extractAdminKey(request, url) {
  const authHeader = request?.headers?.get('Authorization') || '';
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    return sanitizeWebhookSecret(authHeader.slice(7));
  }
  return sanitizeWebhookSecret(url.searchParams.get('key') || '');
}

function sanitizeChatText(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return '';
  return text
    .replace(/(?:\+?855|0)\s*[1-9]\d[\s.-]?\d{2,3}[\s.-]?\d{3,4}/g, '[លាក់លេខការពារសុវត្ថិភាព]')
    .replace(/\b\d{8,12}\b/g, '[លាក់លេខការពារសុវត្ថិភាព]');
}

function validateAndCalculatePricing(details) {
  if (!details || typeof details !== 'object') return details;
  const meta = details.pricingMeta || {};
  const truckCode = LOCAL_TRUCK_RATES[details.truckCode] ? details.truckCode : '1.25T';
  const helpers = Math.min(6, Math.max(0, parseInt(details.helpers, 10) || 0));
  const floorKey = FLOOR_SURCHARGES[meta.floorKey] !== undefined ? meta.floorKey : 'ground';
  const addonsFee = Math.min(55, Math.max(0, Number(meta.addonsFee) || 0));

  let baseAndDistanceFee = 0;
  if (meta.routeMode === 'province') {
    const prov = PROVINCIAL_RATES[meta.provinceKey] || PROVINCIAL_RATES.siem_reap;
    baseAndDistanceFee = prov[truckCode] || 130;
  } else {
    const km = Math.min(500, Math.max(1, Number(meta.km) || 8));
    const localBase = LOCAL_TRUCK_RATES[truckCode] || 20;
    const perKmRate = EXTRA_KM_RATES[truckCode] || 0.8;
    const extraKmFee = km > 10 ? Math.round((km - 10) * perKmRate) : 0;
    baseAndDistanceFee = localBase + extraKmFee;
  }

  const subtotal = +(baseAndDistanceFee + helpers * 8 + FLOOR_SURCHARGES[floorKey] + addonsFee).toFixed(2);
  const rawPromo = String(details.promoCode || '').trim().toUpperCase();
  const promo = PROMO_CODES[rawPromo];
  let discountAmount = 0;
  let validPromoCode = '';

  if (promo) {
    validPromoCode = rawPromo;
    discountAmount =
      promo.type === 'percent'
        ? +(subtotal * (promo.value / 100)).toFixed(2)
        : Math.min(subtotal - 5, promo.value);
    discountAmount = Math.max(0, discountAmount);
  }

  const total = Math.max(5, +(subtotal - discountAmount).toFixed(2));
  const deposit15 = +(total * 0.15).toFixed(2);
  const balance85 = +(total - deposit15).toFixed(2);

  return {
    ...details,
    truckCode,
    helpers,
    promoCode: validPromoCode,
    discountAmount,
    total,
    deposit15,
    balance85,
  };
}

function getStep3And4Keyboard(bookingId, driverDisplay = '') {
  const cleanId = normalizeBookingId(bookingId);
  const rows = [];
  if (driverDisplay) {
    rows.push([{ text: `✅ Step 3: ទទួលដោយ ${driverDisplay}`, callback_data: 'noop' }]);
  } else {
    rows.push([{ text: '🚛 ឡើង Step 3 (ចាត់តាំងឡាន / កំពុងទៅលើក)', callback_data: `step3|${cleanId}` }]);
  }
  rows.push([{ text: '🎉 ឡើង Step 4 (ដឹកជញ្ជូនដល់គោលដៅជោគជ័យ)', callback_data: `step4|${cleanId}` }]);
  return { inline_keyboard: rows };
}

function getApproveKeyboard(bookingId) {
  const cleanId = normalizeBookingId(bookingId);
  return {
    inline_keyboard: [
      [
        {
          text: '✅ ផ្ទៀងផ្ទាត់រួចរាល់ (Approve & Send to Drivers)',
          callback_data: `approve|${cleanId}`,
        },
      ],
    ],
  };
}

async function callTelegramApi(botToken, method, bodyObj) {
  try {
    const res = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(bodyObj),
    });
    const data = await res.json();
    return { ok: Boolean(res.ok && data?.ok), data };
  } catch (err) {
    return { ok: false, data: { description: err?.message || 'Telegram network error' } };
  }
}

async function callGeminiWithFallback(geminiKey, contents, generationConfig = {}) {
  let lastError = 'Gemini API error';
  for (const model of GEMINI_MODELS) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(geminiKey)}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents, generationConfig }),
      });
      if (res.ok) {
        const data = await res.json();
        return { ok: true, data };
      }
      lastError = await res.text();
    } catch (err) {
      lastError = err?.message || 'Network error';
    }
  }
  return { ok: false, error: lastError };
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
        promo_code TEXT DEFAULT '',
        discount_amount REAL DEFAULT 0,
        rating INTEGER DEFAULT 0,
        review_text TEXT DEFAULT '',
        updated_at TEXT
      )`),
      db.prepare(`CREATE TABLE IF NOT EXISTS chat_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        booking_id TEXT NOT NULL,
        sender TEXT NOT NULL,
        message TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`),
      db.prepare(`CREATE TABLE IF NOT EXISTS drivers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        phone TEXT NOT NULL,
        truck_type TEXT DEFAULT '',
        plate TEXT DEFAULT '',
        area TEXT DEFAULT '',
        created_at TEXT NOT NULL
      )`),
    ]);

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
      "promo_code TEXT DEFAULT ''",
      "discount_amount REAL DEFAULT 0",
      "rating INTEGER DEFAULT 0",
      "review_text TEXT DEFAULT ''",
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

async function saveBookingRecord(env, bookingId, adminText = '', driverDispatchText = '', details = null, initialStatus = 'pending_deposit') {
  const cleanId = normalizeBookingId(bookingId);
  if (!cleanId) return;
  if (await ensureD1Tables(env.DB)) {
    try {
      const d = details ? validateAndCalculatePricing(details) : {};
      const cleanPhone = normalizePhone(d.phone || '');
      const hasHelpers = d.helpers !== undefined && d.helpers !== null && d.helpers !== '';
      const helpersVal = hasHelpers ? Math.max(0, parseInt(d.helpers, 10) || 0) : -1;
      await env.DB.prepare(
        `INSERT INTO bookings (
           id, status, admin_text, driver_dispatch_text,
           customer_name, customer_phone, pickup, dropoff,
           truck_code, helpers, booking_datetime, total, deposit15, balance85, map_link, promo_code, discount_amount, updated_at
         )
         VALUES (?1, ?18, ?2, ?3, ?4, ?5, ?6, ?7, ?8, CASE WHEN ?9 >= 0 THEN ?9 ELSE 0 END, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)
         ON CONFLICT(id) DO UPDATE SET
           admin_text = CASE WHEN ?2 != '' THEN ?2 ELSE bookings.admin_text END,
           driver_dispatch_text = CASE WHEN ?3 != '' THEN ?3 ELSE bookings.driver_dispatch_text END,
           customer_name = CASE WHEN ?4 != '' THEN ?4 ELSE bookings.customer_name END,
           customer_phone = CASE WHEN ?5 != '' THEN ?5 ELSE bookings.customer_phone END,
           pickup = CASE WHEN ?6 != '' THEN ?6 ELSE bookings.pickup END,
           dropoff = CASE WHEN ?7 != '' THEN ?7 ELSE bookings.dropoff END,
           truck_code = CASE WHEN ?8 != '' THEN ?8 ELSE bookings.truck_code END,
           helpers = CASE WHEN ?9 >= 0 THEN ?9 ELSE bookings.helpers END,
           booking_datetime = CASE WHEN ?10 != '' THEN ?10 ELSE bookings.booking_datetime END,
           total = CASE WHEN ?11 > 0 THEN ?11 ELSE bookings.total END,
           deposit15 = CASE WHEN ?12 > 0 THEN ?12 ELSE bookings.deposit15 END,
           balance85 = CASE WHEN ?13 > 0 THEN ?13 ELSE bookings.balance85 END,
           map_link = CASE WHEN ?14 != '' THEN ?14 ELSE bookings.map_link END,
           promo_code = CASE WHEN ?15 != '' THEN ?15 ELSE bookings.promo_code END,
           discount_amount = CASE WHEN ?16 > 0 THEN ?16 ELSE bookings.discount_amount END,
           status = CASE WHEN ?18 = 'slip_submitted' AND bookings.status = 'pending_deposit' THEN 'slip_submitted' ELSE bookings.status END,
           updated_at = ?17`
      )
        .bind(
          cleanId,
          adminText,
          driverDispatchText,
          String(d.name || ''),
          cleanPhone,
          String(d.pickup || ''),
          String(d.dropoff || ''),
          String(d.truckCode || ''),
          helpersVal,
          String(d.datetime || ''),
          Number(d.total) || 0,
          Number(d.deposit15) || 0,
          Number(d.balance85) || 0,
          String(d.mapLink || ''),
          String(d.promoCode || ''),
          Number(d.discountAmount) || 0,
          new Date().toISOString(),
          initialStatus
        )
        .run();
    } catch (e) {}
  }
}

async function saveDriverRegistration(env, driverData) {
  if (!(await ensureD1Tables(env.DB))) return false;
  try {
    await env.DB.prepare(
      `INSERT INTO drivers (name, phone, truck_type, plate, area, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)`
    )
      .bind(
        String(driverData.name || '').slice(0, 120),
        normalizePhone(driverData.phone || '').slice(0, 30),
        String(driverData.truck || '').slice(0, 80),
        String(driverData.plate || '').slice(0, 50),
        String(driverData.area || '').slice(0, 200),
        new Date().toISOString()
      )
      .run();
    return true;
  } catch (e) {
    return false;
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

async function getBookingsByPhone(env, rawPhone) {
  const cleanPhone = normalizePhone(rawPhone);
  if (!cleanPhone || cleanPhone.length < 7 || !(await ensureD1Tables(env.DB))) return [];
  const last8 = cleanPhone.slice(-8);
  try {
    const res = await env.DB.prepare(
      `SELECT * FROM bookings WHERE customer_phone LIKE ?1 ORDER BY updated_at DESC LIMIT 10`
    )
      .bind(`%${last8}`)
      .all();
    return res?.results || [];
  } catch (e) {
    return [];
  }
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

async function checkSlipWithGemini(geminiKey, base64Photo, mimeType, expectedDeposit) {
  if (!geminiKey || !base64Photo) return '';
  try {
    const depositHint = Number(expectedDeposit) > 0
      ? `expected deposit $${Number(expectedDeposit).toFixed(2)} USD (1 USD ≈ 4,100 KHR)`
      : `typical booking deposit in USD or KHR`;
    const prompt = `Inspect this Cambodian bank payment receipt (ABA/ACLEDA/KHQR). Extract the paid amount, currency (USD or KHR), transaction status, and compare with ${depositHint}. Respond strictly in JSON: {"paidAmount": number, "currency": "USD"|"KHR"|"UNKNOWN", "isSuccess": boolean, "isAmountSufficient": boolean, "khmerSummary": "1 short Khmer sentence summarizing amount & match status"}.`;

    const geminiRes = await callGeminiWithFallback(
      geminiKey,
      [
        {
          parts: [
            { text: prompt },
            { inlineData: { mimeType: mimeType || 'image/jpeg', data: base64Photo } },
          ],
        },
      ],
      {
        responseMimeType: 'application/json',
        temperature: 0.1,
        maxOutputTokens: 180,
      }
    );

    if (!geminiRes.ok) return '';
    const raw = (geminiRes.data?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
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

    const isTelegramUpdate = Boolean(
      body &&
        !body.action &&
        ((body.callback_query && typeof body.callback_query === 'object') ||
          (body.message && typeof body.message === 'object'))
    );
    const cleanSecret = sanitizeWebhookSecret(env.TELEGRAM_WEBHOOK_SECRET);
    if (isTelegramUpdate) {
      if (!cleanSecret) {
        return new Response(
          JSON.stringify({ ok: false, description: 'Missing TELEGRAM_WEBHOOK_SECRET in Cloudflare settings' }),
          { status: 500, headers: corsHeaders }
        );
      }
      const secretHeader = sanitizeWebhookSecret(request.headers.get('X-Telegram-Bot-Api-Secret-Token') || '');
      if (secretHeader !== cleanSecret) {
        return new Response(JSON.stringify({ ok: false, description: 'Unauthorized webhook' }), {
          status: 401,
          headers: corsHeaders,
        });
      }
    }

    // ========================================================================
    // A. TELEGRAM INLINE BUTTON CALLBACKS (Step 3, Step 4, Admin Approve)
    // ========================================================================
    if (body && body.callback_query) {
      const cb = body.callback_query;
      const botToken = env.TELEGRAM_BOT_TOKEN;

      if (botToken && cb.data === 'noop') {
        await callTelegramApi(botToken, 'answerCallbackQuery', {
          callback_query_id: cb.id,
          text: 'រួចរាល់!',
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: corsHeaders });
      }

      if (botToken && cb.data && (cb.data.startsWith('step3|') || cb.data.startsWith('step4|'))) {
        const [stepAction, rawId] = cb.data.split('|');
        const bookingId = normalizeBookingId(rawId);
        const driverUser = cb.from || {};
        const driverFullName = [driverUser.first_name, driverUser.last_name].filter(Boolean).join(' ').trim() || 'តៃកុងដៃគូ';
        const driverHandle = driverUser.username ? `@${driverUser.username}` : '';
        const driverDisplay = driverHandle ? `${driverFullName} (${driverHandle})` : driverFullName;
        const driverPersonalChatId = String(driverUser.id || '');

        const existingBooking = await getBookingRecord(env, bookingId);

        if (
          stepAction === 'step3' &&
          existingBooking &&
          existingBooking.driver_chat_id &&
          existingBooking.driver_chat_id !== driverPersonalChatId
        ) {
          await callTelegramApi(botToken, 'answerCallbackQuery', {
            callback_query_id: cb.id,
            text: `⚠️ ការងារ #${bookingId} មានតៃកុងផ្សេងទទួលរួចហើយ!`,
            show_alert: true,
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
          callTelegramApi(botToken, 'answerCallbackQuery', {
            callback_query_id: cb.id,
            text: `${statusLabel} (#${bookingId})`,
            show_alert: false,
          }),
          updateBookingStatusD1(env, bookingId, newStatus, driverInfoText, driverPersonalChatId),
        ]);

        if (cb.message?.chat?.id && cb.message?.message_id) {
          const origText = cb.message.text || '';
          const updatedKeyboard =
            stepAction === 'step3'
              ? getStep3And4Keyboard(bookingId, driverDisplay)
              : {
                  inline_keyboard: [
                    [{ text: `🎉 Step 4: បញ្ចប់ដោយ ${driverDisplay}`, callback_data: 'noop' }],
                  ],
                };

          await callTelegramApi(botToken, 'editMessageText', {
            chat_id: cb.message.chat.id,
            message_id: cb.message.message_id,
            text: origText,
            disable_web_page_preview: true,
            reply_markup: updatedKeyboard,
          });
        }

        if (stepAction === 'step3' && driverPersonalChatId && existingBooking) {
          const dmLines = [
            `✅ អ្នកបានទទួលការងារ #${bookingId} ដោយជោគជ័យ!`,
            '--------------------------------',
            existingBooking.customer_name ? `👤 ឈ្មោះភ្ញៀវ៖ ${existingBooking.customer_name}` : '',
            existingBooking.customer_phone
              ? `📞 លេខទូរស័ព្ទភ្ញៀវ៖ ${existingBooking.customer_phone}`
              : '📞 សូមឆាតសួរលេខភ្ញៀវពី Admin (@ChingToEz)',
            existingBooking.pickup ? `📍 ចំណុចលើក៖ ${existingBooking.pickup}` : '',
            existingBooking.dropoff ? `🏁 គោលដៅ៖ ${existingBooking.dropoff}` : '',
            existingBooking.booking_datetime ? `🕒 ម៉ោងណាត់៖ ${existingBooking.booking_datetime}` : '',
            existingBooking.balance85
              ? `💵 ប្រាក់ប្រមូលពីភ្ញៀវពេលដល់ (85%)៖ $${Number(existingBooking.balance85).toFixed(2)}`
              : '',
            existingBooking.map_link ? `🗺️ ផែនទី៖ ${existingBooking.map_link}` : '',
            '--------------------------------',
            '💬 ប្រសិនបើភ្ញៀវផ្ញើសារក្នុងវេបសាយ Bot នឹងបញ្ជូនមកទីនេះដោយស្វ័យប្រវត្តិ (អាចវាយតបធម្មតា ឬ Reply បានភ្លាមៗ)។',
          ].filter(Boolean);

          await callTelegramApi(botToken, 'sendMessage', {
            chat_id: driverPersonalChatId,
            text: dmLines.join('\n'),
            disable_web_page_preview: true,
          });
        }

        if (env.TELEGRAM_CHAT_ID) {
          await callTelegramApi(botToken, 'sendMessage', {
            chat_id: env.TELEGRAM_CHAT_ID,
            text: `${statusLabel}\n🆔 Booking ID: #${bookingId}`,
          });
        }

        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: corsHeaders });
      }

      if (botToken && cb.data && cb.data.startsWith('approve|')) {
        const bookingId = normalizeBookingId(cb.data.split('|')[1] || '');
        await Promise.all([
          callTelegramApi(botToken, 'answerCallbackQuery', {
            callback_query_id: cb.id,
            text: `✅ បានផ្ទៀងផ្ទាត់ការកក់ #${bookingId} រួចរាល់!`,
            show_alert: false,
          }),
          updateBookingStatusD1(env, bookingId, 'verified'),
        ]);

        const origCaption = cb.message?.caption || '';
        if (cb.message?.chat?.id && cb.message?.message_id) {
          await callTelegramApi(botToken, 'editMessageCaption', {
            chat_id: cb.message.chat.id,
            message_id: cb.message.message_id,
            caption: origCaption.replace('(PENDING)', '(VERIFIED ✅)'),
            reply_markup: getStep3And4Keyboard(bookingId),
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
            const dispatchRes = await callTelegramApi(botToken, 'sendMessage', {
              chat_id: driverChatId,
              text: dispatchText,
              disable_web_page_preview: true,
              reply_markup: getStep3And4Keyboard(bookingId),
            });
            if (!dispatchRes.ok && env.TELEGRAM_CHAT_ID) {
              await callTelegramApi(botToken, 'sendMessage', {
                chat_id: env.TELEGRAM_CHAT_ID,
                text: `⚠️ មិនអាចបញ្ជូនការងារ #${bookingId} ទៅ Group តៃកុងបានទេ៖ ${dispatchRes.data?.description || 'Check DRIVER_CHAT_ID / Bot Admin'}`,
              });
            }
          }
        }
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: corsHeaders });
    }

    // ========================================================================
    // B. HANDLE TELEGRAM INCOMING MESSAGE (PRIVATE CHAT & REPLY FALLBACK)
    // ========================================================================
    if (body && body.message && body.message.text && !body.message.from?.is_bot) {
      const senderChatId = String(body.message.chat?.id || '');
      const replyText = body.message.reply_to_message?.text || body.message.reply_to_message?.caption || '';
      const idMatch =
        replyText.match(/\[CHAT\s+#?(KM-[A-Z0-9]+)\]/i) ||
        body.message.text.match(/#(KM-[A-Z0-9]+)/i);

      let targetBookingId = idMatch ? idMatch[1] : '';

      if (!targetBookingId && body.message.chat?.type === 'private' && senderChatId && (await ensureD1Tables(env.DB))) {
        const latestJob = await env.DB.prepare(
          `SELECT id FROM bookings
           WHERE driver_chat_id = ?1 AND status IN ('driver_assigned', 'verified')
           ORDER BY updated_at DESC LIMIT 1`
        )
          .bind(senderChatId)
          .first();

        if (latestJob?.id) {
          targetBookingId = latestJob.id;
        } else if (senderChatId === String(env.TELEGRAM_CHAT_ID || '')) {
          const latestAdminJob = await env.DB.prepare(
            `SELECT id FROM bookings
             WHERE status IN ('pending_deposit', 'slip_submitted', 'verified', 'driver_assigned')
             ORDER BY updated_at DESC LIMIT 1`
          ).first();
          if (latestAdminJob?.id) {
            targetBookingId = latestAdminJob.id;
          }
        }
      }

      if (targetBookingId) {
        const cleanMsg = body.message.text.replace(/#(KM-[A-Z0-9]+)/gi, '').trim() || body.message.text;
        await saveChatMessage(env, targetBookingId, 'driver', cleanMsg);
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: corsHeaders });
    }

    const action = body?.action;

    // ========================================================================
    // 0B. SUBMIT DRIVER RATING & FEEDBACK (WITH VALIDATION)
    // ========================================================================
    if (action === 'submit_rating') {
      const bookingId = normalizeBookingId(body.bookingId);
      const rating = Math.min(5, Math.max(1, parseInt(body.rating, 10) || 5));
      const reviewText = String(body.reviewText || '').trim().slice(0, 500);
      if (!bookingId) {
        return new Response(JSON.stringify({ ok: false, description: 'Invalid bookingId' }), {
          status: 400,
          headers: corsHeaders,
        });
      }

      const existing = await getBookingRecord(env, bookingId);
      if (!existing) {
        return new Response(JSON.stringify({ ok: false, description: 'Booking not found' }), {
          status: 404,
          headers: corsHeaders,
        });
      }
      if (!['driver_assigned', 'completed'].includes(existing.status)) {
        return new Response(JSON.stringify({ ok: false, description: 'Booking not eligible for rating yet' }), {
          status: 400,
          headers: corsHeaders,
        });
      }
      if (Number(existing.rating) > 0) {
        return new Response(JSON.stringify({ ok: false, description: 'Booking already rated' }), {
          status: 409,
          headers: corsHeaders,
        });
      }

      await env.DB.prepare(
        `UPDATE bookings SET rating = ?1, review_text = ?2, updated_at = ?3 WHERE id = ?4`
      )
        .bind(rating, reviewText, new Date().toISOString(), bookingId)
        .run();

      if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
        const stars = '⭐'.repeat(rating);
        await callTelegramApi(env.TELEGRAM_BOT_TOKEN, 'sendMessage', {
          chat_id: env.TELEGRAM_CHAT_ID,
          text: `🌟 CUSTOMER REVIEW (#${bookingId})\nRating: ${stars} (${rating}/5)\nComment: ${reviewText || 'No comment'}`,
        });
      }
      return new Response(JSON.stringify({ ok: true, rating, reviewText }), {
        status: 200,
        headers: corsHeaders,
      });
    }

    // ========================================================================
    // 0C. REGISTER DRIVER PARTNER -> SAVE TO D1 & NOTIFY TELEGRAM
    // ========================================================================
    if (action === 'register_driver') {
      const botToken = env.TELEGRAM_BOT_TOKEN;
      const chatId = env.TELEGRAM_CHAT_ID;
      const text = String(body.text || '').slice(0, 4000);
      if (!body.name || !body.phone || !text.trim()) {
        return new Response(JSON.stringify({ ok: false, description: 'Missing driver details' }), {
          status: 400,
          headers: corsHeaders,
        });
      }

      await saveDriverRegistration(env, body);

      if (!botToken || !chatId) {
        return new Response(
          JSON.stringify({ ok: false, description: 'Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID' }),
          { status: 500, headers: corsHeaders }
        );
      }

      const tgRes = await callTelegramApi(botToken, 'sendMessage', {
        chat_id: chatId,
        text,
        disable_web_page_preview: true,
      });
      return new Response(JSON.stringify(tgRes.data), { status: tgRes.ok ? 200 : 502, headers: corsHeaders });
    }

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
      const targetChatId = savedBooking?.driver_chat_id || env.TELEGRAM_CHAT_ID;

      if (botToken && targetChatId) {
        await callTelegramApi(botToken, 'sendMessage', {
          chat_id: targetChatId,
          text: `💬 [CHAT #${bookingId}] អតិថិជនផ្ញើសារ៖\n"${savedMsg.message}"\n\n👉 វាយសារតបធម្មតា ឬចុច Reply ដើម្បីឆ្លើយតបទៅអតិថិជនវិញ។`,
          disable_web_page_preview: true,
        });
      }

      return new Response(JSON.stringify({ ok: true, data: savedMsg }), { status: 200, headers: corsHeaders });
    }

    // ========================================================================
    // 1. SEND TEXT MESSAGE TO TELEGRAM & SAVE VALIDATED BOOKING IN D1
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

      const text = String(body.text || '').slice(0, 4000);
      if (!text.trim()) {
        return new Response(JSON.stringify({ ok: false, description: 'Empty message' }), {
          status: 400,
          headers: corsHeaders,
        });
      }

      const idMatch = text.match(/#(KM-[A-Z0-9]+)/i);
      const cleanBookingId = idMatch ? normalizeBookingId(idMatch[1]) : '';
      let verifiedPricing = null;
      if (cleanBookingId) {
        verifiedPricing = body.orderDetails ? validateAndCalculatePricing(body.orderDetails) : null;
        await saveBookingRecord(env, cleanBookingId, text, body.driverDispatchText || '', verifiedPricing);
      }

      const tgRes = await callTelegramApi(botToken, 'sendMessage', {
        chat_id: chatId,
        text,
        disable_web_page_preview: true,
      });

      const responseBody = {
        ...tgRes.data,
        verifiedPricing: verifiedPricing
          ? {
              total: verifiedPricing.total,
              deposit15: verifiedPricing.deposit15,
              balance85: verifiedPricing.balance85,
              promoCode: verifiedPricing.promoCode,
            }
          : undefined,
      };
      return new Response(JSON.stringify(responseBody), { status: tgRes.ok ? 200 : 502, headers: corsHeaders });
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

      const base64Data = String(body.base64Photo || '').trim();
      if (!base64Data) {
        return new Response(JSON.stringify({ ok: false, description: 'Missing photo data' }), {
          status: 400,
          headers: corsHeaders,
        });
      }

      const mimeType = body.mimeType || 'image/jpeg';
      const fileName = String(body.fileName || 'slip.jpg').slice(0, 120);

      let bytes;
      try {
        const binaryStr = atob(base64Data);
        const len = binaryStr.length;
        bytes = new Uint8Array(len);
        for (let i = 0; i < len; i++) {
          bytes[i] = binaryStr.charCodeAt(i);
        }
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, description: 'Invalid base64 image data' }), {
          status: 400,
          headers: corsHeaders,
        });
      }

      const cleanBookingId = normalizeBookingId(body.bookingId || '');
      let expectedDeposit = body.expectedDeposit || '';
      if (cleanBookingId) {
        await saveBookingRecord(env, cleanBookingId, '', body.driverDispatchText || '', null, 'slip_submitted');
        const saved = await getBookingRecord(env, cleanBookingId);
        if (saved && Number(saved.deposit15) > 0) {
          expectedDeposit = saved.deposit15;
        }
      }

      const aiNote = await checkSlipWithGemini(env.GEMINI_API_KEY, base64Data, mimeType, expectedDeposit);
      const photoBlob = new Blob([bytes], { type: mimeType });

      let finalCaption = String(body.caption || '');
      if (aiNote) {
        finalCaption = `${finalCaption}\n${aiNote}`;
      }

      const formData = new FormData();
      formData.append('chat_id', chatId);
      formData.append('photo', photoBlob, fileName);
      if (finalCaption) {
        formData.append('caption', finalCaption.slice(0, 1024));
      }
      if (cleanBookingId) {
        formData.append('reply_markup', JSON.stringify(getApproveKeyboard(cleanBookingId)));
      }

      const tgRes = await fetch(`https://api.telegram.org/bot${botToken}/sendPhoto`, {
        method: 'POST',
        body: formData,
      });
      const tgData = await tgRes.json();
      return new Response(JSON.stringify(tgData), { status: tgRes.ok ? 200 : 502, headers: corsHeaders });
    }

    // ========================================================================
    // 3. ANALYZE ROOM / CARGO IMAGE USING GEMINI AI (WITH FALLBACK)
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

      const geminiRes = await callGeminiWithFallback(
        geminiKey,
        [
          {
            parts: [
              { text: String(body.prompt || 'Analyze this cargo image and recommend truck size.').slice(0, 1000) },
              {
                inlineData: {
                  mimeType: body.mimeType || 'image/jpeg',
                  data: body.base64Data,
                },
              },
            ],
          },
        ],
        {
          responseMimeType: 'application/json',
          temperature: 0.2,
        }
      );

      if (!geminiRes.ok) {
        return new Response(JSON.stringify({ ok: false, error: geminiRes.error }), { status: 502, headers: corsHeaders });
      }

      const rawText = geminiRes.data?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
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
        const cleanSecret = sanitizeWebhookSecret(env.TELEGRAM_WEBHOOK_SECRET);

        if (url.searchParams.get('setup_webhook') === '1') {
          if (!cleanSecret) {
            return new Response(
              JSON.stringify({ ok: false, error: 'Missing TELEGRAM_WEBHOOK_SECRET in Cloudflare settings' }),
              { status: 500, headers: corsHeaders }
            );
          }
          const providedKey = extractAdminKey(request, url);
          if (providedKey !== cleanSecret) {
            return new Response(
              JSON.stringify({ ok: false, error: 'Unauthorized: provide Bearer token or &key=YOUR_TELEGRAM_WEBHOOK_SECRET' }),
              { status: 401, headers: corsHeaders }
            );
          }

          const botToken = env.TELEGRAM_BOT_TOKEN;
          if (!botToken) {
            return new Response(
              JSON.stringify({ ok: false, error: 'Missing TELEGRAM_BOT_TOKEN in Cloudflare Variables/Secrets' }),
              { status: 500, headers: corsHeaders }
            );
          }

          const webhookUrl = `${url.origin}/khmermove-api`;
          const payload = {
            url: webhookUrl,
            allowed_updates: ['message', 'callback_query'],
            drop_pending_updates: false,
            secret_token: cleanSecret,
          };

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
                secretTokenAttached: true,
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

        if (url.searchParams.get('admin_orders') === '1') {
          if (!cleanSecret) {
            return new Response(
              JSON.stringify({ ok: false, error: 'Missing TELEGRAM_WEBHOOK_SECRET in Cloudflare settings' }),
              { status: 500, headers: corsHeaders }
            );
          }
          const providedKey = extractAdminKey(request, url);
          if (providedKey !== cleanSecret) {
            return new Response(
              JSON.stringify({ ok: false, error: 'Unauthorized admin key' }),
              { status: 401, headers: corsHeaders }
            );
          }
          if (!(await ensureD1Tables(env.DB))) {
            return new Response(JSON.stringify({ ok: false, error: 'D1 not bound' }), {
              status: 500,
              headers: corsHeaders,
            });
          }
          const rows = await env.DB.prepare(
            `SELECT id, status, driver_info, customer_name, customer_phone, pickup, dropoff, truck_code, helpers, booking_datetime, total, deposit15, balance85, promo_code, rating, review_text, updated_at
             FROM bookings ORDER BY updated_at DESC LIMIT 50`
          ).all();
          const driversRows = await env.DB.prepare(
            `SELECT id, name, phone, truck_type, plate, area, created_at FROM drivers ORDER BY id DESC LIMIT 50`
          ).all();
          return new Response(
            JSON.stringify({ ok: true, orders: rows?.results || [], drivers: driversRows?.results || [] }),
            { status: 200, headers: corsHeaders }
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

        const phoneQuery = url.searchParams.get('phone');
        if (phoneQuery) {
          const rows = await getBookingsByPhone(env, phoneQuery);
          const orders = rows.map((r) => ({
            id: `#${r.id}`,
            name: maskName(r.customer_name),
            phone: maskPhone(r.customer_phone),
            pickup: r.pickup || 'Phnom Penh',
            dropoff: r.dropoff || 'Destination',
            truckCode: r.truck_code || '1.25T',
            helpers: r.helpers || 0,
            datetime: r.booking_datetime || '',
            total: Number(r.total) || 0,
            deposit15: Number(r.deposit15) || 0,
            balance85: Number(r.balance85) || 0,
            status: r.status || 'pending_deposit',
            driverInfo: r.driver_info || '',
            rating: Number(r.rating) || 0,
            reviewText: r.review_text || '',
          }));
          return new Response(
            JSON.stringify({ ok: true, orders }),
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
                  name: maskName(dbRecord.customer_name),
                  phone: maskPhone(dbRecord.customer_phone),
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
                  rating: Number(dbRecord.rating) || 0,
                  reviewText: dbRecord.review_text || '',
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
            service: 'Khmer Move API Worker v2.7 (Hardened)',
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
