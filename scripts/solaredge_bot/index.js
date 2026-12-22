require('dotenv').config();
const TelegramBot = require('node-telegram-bot-api').default || require('node-telegram-bot-api');
const axios = require('axios');
const fs = require('fs');
const https = require('https');
const mqtt = require('mqtt');
const net = require('net');

// Variables d'entorn
const TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN || process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID = process.env.CHAT_ID || process.env.TELEGRAM_CHAT_ID;
const TELEGRAM_TOPIC_ID = process.env.TELEGRAM_TOPIC_ID ? parseInt(process.env.TELEGRAM_TOPIC_ID, 10) : null;
const SOLAREDGE_SITE_ID = process.env.SOLAREDGE_SITE_ID;
const SOLAREDGE_API_KEY = process.env.SOLAREDGE_API_KEY;

// Configuració Modbus TCP Local (Inversor SolarEdge)
const MODBUS_ENABLED = process.env.MODBUS_ENABLED !== 'false';
const MODBUS_HOST = process.env.MODBUS_INVERTER_IP || '192.168.2.213';
const MODBUS_PORT = parseInt(process.env.MODBUS_INVERTER_PORT, 10) || 1502;
const MODBUS_UNIT_ID = parseInt(process.env.MODBUS_UNIT_ID, 10) || 2;
const MODBUS_TIMEOUT_MS = parseInt(process.env.MODBUS_TIMEOUT_MS, 10) || 6000;

const MQTT_HOST = process.env.MQTT_BROKER_HOST || 'mosquitto';
const MQTT_PORT = process.env.MQTT_PORT || 1883;
const CUMULUS_URL = process.env.CUMULUS_URL || 'http://cumulusmx:8998';
const POLL_INTERVAL_MS = (parseInt(process.env.SOLAR_POLL_INTERVAL_SEC, 10) || 60) * 1000;

// Esglaons d'alerta de consum alt (diferencial consum - generació)
const CONSUMPTION_THRESHOLDS = [500, 650, 800, 900, 1000, 1200, 1500, 1700, 2000];

// ------------------------------------------------------------------------------
// Finestra de Monitoratge Actiu Dinàmic (Adaptat a les Hores de Llum Solar)
// ------------------------------------------------------------------------------
const SALLENT_LAT = 41.8219;
const SALLENT_LON = 1.8953;

let lastCumulusData = null;

// Càlcul astronòmic autònom de sortida i posta de sol (NOAA Solar Algorithm) per a Sallent
function calculateSolarTimes(date = new Date(), lat = SALLENT_LAT, lon = SALLENT_LON) {
  const rad = Math.PI / 180;
  const deg = 180 / Math.PI;

  const startOfYear = new Date(date.getFullYear(), 0, 0);
  const diff = date - startOfYear;
  const dayOfYear = Math.floor(diff / (1000 * 60 * 60 * 24));

  const gamma = 2 * Math.PI / 365 * (dayOfYear - 1 + (date.getHours() - 12) / 24);

  const eqtime = 229.18 * (
    0.000075 + 0.001868 * Math.cos(gamma) - 0.032077 * Math.sin(gamma)
    - 0.014615 * Math.cos(2 * gamma) - 0.040849 * Math.sin(2 * gamma)
  );

  const decl = 0.006918 - 0.399912 * Math.cos(gamma) + 0.070257 * Math.sin(gamma)
    - 0.006758 * Math.cos(2 * gamma) + 0.000907 * Math.sin(2 * gamma)
    - 0.002697 * Math.cos(3 * gamma) + 0.0148 * Math.sin(3 * gamma);

  const zenithRad = 90.833 * rad; // Zenith estàndard per refracció atmosfèrica
  const latRad = lat * rad;
  const cosHA = (Math.cos(zenithRad) - Math.sin(latRad) * Math.sin(decl)) / (Math.cos(latRad) * Math.cos(decl));

  if (cosHA > 1 || cosHA < -1) return null;

  const haDeg = Math.acos(cosHA) * deg;

  const solarNoonUTC = 720 - 4 * lon - eqtime;
  const sunriseUTC = solarNoonUTC - 4 * haDeg;
  const sunsetUTC = solarNoonUTC + 4 * haDeg;

  const tzOffsetMins = -date.getTimezoneOffset();
  const sunriseLocalMins = Math.round(sunriseUTC + tzOffsetMins);
  const sunsetLocalMins = Math.round(sunsetUTC + tzOffsetMins);

  const formatTime = (mins) => {
    const h = Math.floor(mins / 60) % 24;
    const m = mins % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  };

  return {
    sunriseMins: sunriseLocalMins,
    sunsetMins: sunsetLocalMins,
    sunriseStr: formatTime(sunriseLocalMins),
    sunsetStr: formatTime(sunsetLocalMins)
  };
}

// Determina la finestra de llum solar del dia (Càlcul astronòmic NOAA adaptat al canvi d'hora DST + validació Cumulus MX)
function getDaylightWindow(date = new Date()) {
  let sunriseStr = null;
  let sunsetStr = null;
  let sunriseMins = null;
  let sunsetMins = null;

  // 1. Càlcul astronòmic NOAA solar autònom (patró d'or físic amb fus horari local dinàmic)
  const astro = calculateSolarTimes(date);
  if (astro) {
    sunriseMins = astro.sunriseMins;
    sunsetMins = astro.sunsetMins;
    sunriseStr = astro.sunriseStr;
    sunsetStr = astro.sunsetStr;
  }

  // 2. Comprovació de dades de Cumulus MX: només s'utilitzen si són coherents amb l'astronomia (evita desfasaments DST de +-1h)
  if (lastCumulusData) {
    let cRiseMins = null;
    let cSetMins = null;
    let cRiseStr = null;
    let cSetStr = null;

    if (lastCumulusData.Sunrise && typeof lastCumulusData.Sunrise === 'string' && lastCumulusData.Sunrise.includes(':')) {
      const s = lastCumulusData.Sunrise.trim();
      const [h, m] = s.split(':').map(Number);
      if (!isNaN(h) && !isNaN(m)) {
        cRiseStr = s;
        cRiseMins = h * 60 + m;
      }
    }
    if (lastCumulusData.Sunset && typeof lastCumulusData.Sunset === 'string' && lastCumulusData.Sunset.includes(':')) {
      const s = lastCumulusData.Sunset.trim();
      const [h, m] = s.split(':').map(Number);
      if (!isNaN(h) && !isNaN(m)) {
        cSetStr = s;
        cSetMins = h * 60 + m;
      }
    }

    if (cRiseMins !== null && cSetMins !== null && astro) {
      const diffRise = Math.abs(cRiseMins - astro.sunriseMins);
      const diffSet = Math.abs(cSetMins - astro.sunsetMins);
      // Si la diferència és > 30 minuts, Cumulus MX té un desfasament horari (p.ex. canvi d'hora d'estiu/hivern pendent de rollover a mitjanit)
      if (diffRise > 30 || diffSet > 30) {
        // Mantenim els valors d'astro (astronòmicament exactes per Sallent segons DST actual)
      } else {
        // Si són pràcticament idèntics (diferència <= 30 min), Cumulus està perfectament alineat
        sunriseStr = cRiseStr;
        sunsetStr = cSetStr;
        sunriseMins = cRiseMins;
        sunsetMins = cSetMins;
      }
    }
  }

  // 3. Fallback d'emergència per mesos si el càlcul astronòmic fallés
  if (sunriseMins === null || sunsetMins === null) {
    const isSummerOffset = date.getTimezoneOffset() <= -120; // UTC+2 (horari d'estiu CEST)
    const month = date.getMonth();
    const monthlyFallbacks = [
      { rise: '08:15', set: '17:45' }, // Gen (CET)
      { rise: '07:50', set: '18:25' }, // Feb (CET)
      { rise: isSummerOffset ? '07:45' : '06:45', set: isSummerOffset ? '20:10' : '19:10' }, // Mar
      { rise: '07:05', set: '20:35' }, // Abr (CEST)
      { rise: '06:30', set: '21:10' }, // Mai (CEST)
      { rise: '06:15', set: '21:35' }, // Jun (CEST)
      { rise: '06:25', set: '21:30' }, // Jul (CEST)
      { rise: '07:00', set: '21:00' }, // Ago (CEST)
      { rise: '07:35', set: '20:10' }, // Set (CEST)
      { rise: isSummerOffset ? '08:05' : '07:15', set: isSummerOffset ? '19:00' : '17:58' }, // Oct
      { rise: '07:45', set: '17:35' }, // Nov (CET)
      { rise: '08:15', set: '17:25' }  // Des (CET)
    ];
    const fb = monthlyFallbacks[month];
    sunriseStr = fb.rise;
    sunsetStr = fb.set;
    const [rh, rm] = sunriseStr.split(':').map(Number);
    const [sh, sm] = sunsetStr.split(':').map(Number);
    sunriseMins = rh * 60 + rm;
    sunsetMins = sh * 60 + sm;
  }

  // Marge actiu adaptat a la generació solar:
  // - Comença 15 min abans de la sortida de sol (albada, primera llum difusa)
  // - Acaba 20 min després de la posta de sol (crepuscle, quan la producció solar cau a 0 W)
  const startMins = Math.max(0, sunriseMins - 15);
  const endMins = Math.min(24 * 60 - 1, sunsetMins + 20);

  const formatTime = (mins) => {
    const h = Math.floor(mins / 60) % 24;
    const m = mins % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  };

  return {
    sunriseStr,
    sunsetStr,
    sunriseMins,
    sunsetMins,
    startMins,
    endMins,
    startStr: formatTime(startMins),
    endStr: formatTime(endMins)
  };
}

// Finestra de monitoratge actiu dinàmic segons hores de llum solar
function isMonitoringActive(date = new Date()) {
  const nowMins = date.getHours() * 60 + date.getMinutes();
  const w = getDaylightWindow(date);
  return nowMins >= w.startMins && nowMins < w.endMins;
}

// Botons interactius per al Panell en Directe
const liveDashboardButtons = {
  reply_markup: {
    inline_keyboard: [
      [
        { text: '🔄 Actualitzar Ara', callback_data: 'cmd_refresh_live' },
        { text: '🌤 Clima Davis', callback_data: 'cmd_clima' }
      ]
    ]
  }
};

// Botons interactius per a respostes sota demanda
const actionButtons = {
  reply_markup: {
    inline_keyboard: [
      [
        { text: '⚡ Estat Solar', callback_data: 'cmd_estat' },
        { text: '🌤 Clima Davis', callback_data: 'cmd_clima' }
      ]
    ]
  }
};

// Inicialització del Bot de Telegram
const bot = new TelegramBot(TELEGRAM_TOKEN, { polling: true });

bot.on('polling_error', (error) => {
  console.log('⚠️ Error de connexió amb Telegram:', error.code || error.message);
});

bot.on('message', (msg) => {
  if (msg.text) {
    console.log(`📩 [Telegram] Chat ID: ${msg.chat.id} (${msg.chat.title || 'Privat'}), Topic ID: ${msg.message_thread_id || 'General'}, Text: ${msg.text}`);
  }
});

// ------------------------------------------------------------------------------
// Client MQTT: Telemetria 24/7 cap a Mosquitto i recepció de dades Davis
// ------------------------------------------------------------------------------
console.log(`[MQTT] Conectant a mqtt://${MQTT_HOST}:${MQTT_PORT}...`);
const mqttClient = mqtt.connect(`mqtt://${MQTT_HOST}:${MQTT_PORT}`, {
  reconnectPeriod: 5000,
});

const weatherState = {
  temperatura: 'N/D',
  humedad: 'N/D',
  viento_velocidad: 'N/D',
  viento_direccion: 'N/D',
  lluvia_hoy: 'N/D',
  presion: 'N/D',
  radiacion_solar: null,
  uv: null,
  last_update: null
};

mqttClient.on('connect', () => {
  console.log('✅ [MQTT] Conectat correctament al broker Mosquitto.');
  mqttClient.subscribe(['clima/#'], (err) => {
    if (err) console.error('❌ [MQTT] Error en subscripció a clima/#:', err);
    else console.log('📡 [MQTT] Subscrit a canal meteorològic clima/#');
  });
});

mqttClient.on('message', (topic, message) => {
  const payload = message.toString();
  const subtopic = topic.split('/')[1];
  if (topic.startsWith('clima/') && subtopic) {
    weatherState[subtopic] = payload;
    weatherState.last_update = new Date();
  }
});

function publishSolarToMqtt(pvWatts, loadWatts, gridWatts, energyTodayKwh) {
  if (!mqttClient.connected) return;
  try {
    mqttClient.publish('solar/power', pvWatts.toFixed(0), { retain: true });
    mqttClient.publish('solar/load', loadWatts.toFixed(0), { retain: true });
    mqttClient.publish('solar/grid', gridWatts.toFixed(0), { retain: true });
    if (energyTodayKwh !== undefined && energyTodayKwh !== null && !isNaN(energyTodayKwh)) {
      mqttClient.publish('solar/energy_today', Number(energyTodayKwh).toFixed(2), { retain: true });
    }
    mqttClient.publish('solar/status', JSON.stringify({
      power_w: Math.round(pvWatts),
      load_w: Math.round(loadWatts),
      grid_w: Math.round(gridWatts),
      energy_today_kwh: (energyTodayKwh !== undefined && energyTodayKwh !== null && !isNaN(energyTodayKwh)) ? Number(Number(energyTodayKwh).toFixed(2)) : undefined,
      timestamp: new Date().toISOString()
    }), { retain: true });
  } catch (err) {
    console.error('❌ [MQTT] Error publicant dades solars:', err.message);
  }
}

// ------------------------------------------------------------------------------
// Gestió de Memòria Diària Persistent
// ------------------------------------------------------------------------------
const MEMORY_FILE = './memoria.json';

function getTodayStr() {
  const d = new Date();
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

let state = {
  date: getTodayStr(),
  liveMessageId: null,
  summarySentDate: null,
  currentConsumptionTierIndex: -1,
  lastAlertMessageId: null,
  pendingDeleteAlertIds: [],
  pvMax: 0,
  pvMaxTime: '--:--',
  pvSum: 0,
  pvCount: 0,
  loadMax: 0,
  loadMaxTime: '--:--',
  loadSum: 0,
  loadCount: 0,
  gridExportMax: 0,
  gridExportMaxTime: '--:--',
  gridImportMax: 0,
  gridImportMaxTime: '--:--',
  energyTodayKwh: 0,
  midnightLifetimeKwh: 0,
  lastLifetimeKwh: 0
};

function loadMemory() {
  const toFiniteNonNeg = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
  const sanitizeIdList = (arr) => (Array.isArray(arr) ? [...new Set(arr.filter((id) => Number.isInteger(id) && id > 0))] : []);
  if (fs.existsSync(MEMORY_FILE)) {
    try {
      const data = JSON.parse(fs.readFileSync(MEMORY_FILE, 'utf8'));
      const today = getTodayStr();
      const isToday = data.date === today || data.date === new Date().getDate();
      if (isToday) {
        state = {
          ...state,
          ...data,
          date: today
        };
        state.pvMax = toFiniteNonNeg(state.pvMax);
        state.pvSum = toFiniteNonNeg(state.pvSum);
        state.pvCount = toFiniteNonNeg(state.pvCount);
        state.loadMax = toFiniteNonNeg(state.loadMax);
        state.loadSum = toFiniteNonNeg(state.loadSum);
        state.loadCount = toFiniteNonNeg(state.loadCount);
        state.gridExportMax = toFiniteNonNeg(state.gridExportMax);
        state.gridImportMax = toFiniteNonNeg(state.gridImportMax);
        state.energyTodayKwh = toFiniteNonNeg(state.energyTodayKwh);
        state.midnightLifetimeKwh = toFiniteNonNeg(state.midnightLifetimeKwh);
        state.lastLifetimeKwh = toFiniteNonNeg(state.lastLifetimeKwh);
        state.lastAlertMessageId = Number.isInteger(state.lastAlertMessageId) && state.lastAlertMessageId > 0 ? state.lastAlertMessageId : null;
        state.pendingDeleteAlertIds = sanitizeIdList(state.pendingDeleteAlertIds);
        if (state.pvMax === 0) state.pvMaxTime = '--:--';
        if (state.loadMax === 0) state.loadMaxTime = '--:--';
        if (state.gridExportMax === 0) state.gridExportMaxTime = '--:--';
        if (state.gridImportMax === 0) state.gridImportMaxTime = '--:--';
        delete state.dailyMax;
      } else {
        state.date = today;
        const leftoverPending = sanitizeIdList(data.pendingDeleteAlertIds);
        if (Number.isInteger(data.lastAlertMessageId) && data.lastAlertMessageId > 0 && !leftoverPending.includes(data.lastAlertMessageId)) {
          leftoverPending.push(data.lastAlertMessageId);
        }
        state.pendingDeleteAlertIds = leftoverPending;
      }
    } catch (e) {
      console.error('Error llegint memoria.json:', e.message);
    }
  }
}

function saveMemory() {
  try {
    fs.writeFileSync(MEMORY_FILE, JSON.stringify(state, null, 2));
  } catch (e) {
    console.error('Error desant memoria.json:', e.message);
  }
}

loadMemory();

// ------------------------------------------------------------------------------
// Consultes a Cumulus MX
// ------------------------------------------------------------------------------
async function fetchCumulusRaw() {
  try {
    const res = await axios.get(`${CUMULUS_URL}/api/data/currentdata`, { timeout: 4000 });
    const data = res.data || {};
    if (data && Object.keys(data).length > 0) {
      lastCumulusData = data;
    }
    return data;
  } catch (err) {
    return lastCumulusData || {};
  }
}

async function fetchWeatherFromCumulus() {
  const d = await fetchCumulusRaw();
  if (d && d.OutdoorTemp !== undefined && d.OutdoorTemp !== null) {
    if (mqttClient.connected) {
      mqttClient.publish('clima/temperatura', String(d.OutdoorTemp), { retain: true });
      mqttClient.publish('clima/humedad', String(d.OutdoorHum), { retain: true });
      mqttClient.publish('clima/presion', String(d.Pressure), { retain: true });
      mqttClient.publish('clima/viento_velocidad', String(d.WindAverage ?? d.WindLatest ?? 0), { retain: true });
      mqttClient.publish('clima/viento_direccion', String(d.Bearing ?? 0), { retain: true });
      mqttClient.publish('clima/lluvia_hoy', String(d.RainToday ?? 0), { retain: true });
      if (d.SolarRad !== undefined && d.SolarRad !== null) {
        mqttClient.publish('clima/radiacion_solar', String(d.SolarRad), { retain: true });
      }
      if (d.UVindex !== undefined && d.UVindex !== null) {
        mqttClient.publish('clima/uv', String(d.UVindex), { retain: true });
      }
    }
    weatherState.temperatura = d.OutdoorTemp;
    weatherState.humedad = d.OutdoorHum;
    weatherState.presion = d.Pressure;
    weatherState.viento_velocidad = d.WindAverage ?? d.WindLatest ?? 0;
    weatherState.viento_direccion = d.Bearing ?? 0;
    weatherState.lluvia_hoy = d.RainToday ?? 0;
    weatherState.radiacion_solar = d.SolarRad;
    weatherState.uv = d.UVindex;
    weatherState.last_update = new Date();
  }
}

// ------------------------------------------------------------------------------
// Estat del Cel (Càlcul radiació solar vs teòrica i llum diürna)
// ------------------------------------------------------------------------------
function getSkyCondition(solarRadVal, maxRadVal, sunriseStr, sunsetStr) {
  const now = new Date();
  const nowMins = now.getHours() * 60 + now.getMinutes();

  let riseMins = 7 * 60 + 30;
  let setMins = 20 * 60;
  if (sunriseStr && sunriseStr.includes(':')) {
    const [h, m] = sunriseStr.split(':').map(Number);
    riseMins = h * 60 + m;
  }
  if (sunsetStr && sunsetStr.includes(':')) {
    const [h, m] = sunsetStr.split(':').map(Number);
    setMins = h * 60 + m;
  }

  const isDaylight = nowMins >= riseMins && nowMins < setMins;
  const solarRad = parseFloat(solarRadVal) || 0;
  const maxRad = parseFloat(maxRadVal) || 0;

  if (!isDaylight || maxRad <= 25) {
    return {
      status: '🌙 Cel nocturn',
      desc: 'Sol post / Nit'
    };
  }

  if (maxRad <= 60) {
    return {
      status: '🌅 Alba / Crepuscle',
      desc: 'Llum crepuscular'
    };
  }

  const ratio = solarRad / maxRad;
  if (ratio >= 0.75) {
    return {
      status: '☀️ Cel serè',
      desc: 'Molt assolellat / Sense núvols'
    };
  } else if (ratio >= 0.50) {
    return {
      status: '🌤 Sol i núvols',
      desc: 'Parcialment cobert / Intervals de sol'
    };
  } else if (ratio >= 0.25) {
    return {
      status: '⛅ Bastant ennuvolat',
      desc: 'Cobert amb claraboies'
    };
  } else {
    return {
      status: '☁️ Cobert / Tapat',
      desc: 'Cel tapat per núvols densos'
    };
  }
}

// ------------------------------------------------------------------------------
// Consulta Modbus TCP Local (i fallback a Cloud API)
// ------------------------------------------------------------------------------
let nextModbusTxId = Math.floor(Math.random() * 60000) + 1;
const recentModbusRequests = []; // { txId, startAddr, regCount, sentAt }

function recordModbusRequest(txId, startAddr, regCount) {
  const now = Date.now();
  recentModbusRequests.push({ txId, startAddr, regCount, sentAt: now });
  while (recentModbusRequests.length > 10 || (recentModbusRequests.length > 0 && now - recentModbusRequests[0].sentAt > 15000)) {
    recentModbusRequests.shift();
  }
}

function matchesRecentModbusRequest(respTxId, startAddr, regCount) {
  const now = Date.now();
  return recentModbusRequests.some(
    (r) => r.txId === respTxId && r.startAddr === startAddr && r.regCount === regCount && (now - r.sentAt) <= 15000
  );
}

function readModbusRegisters(ip, port, unitId, startAddr, regCount, timeoutMs = MODBUS_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const socket = new net.Socket();
    let isDone = false;
    let buffer = Buffer.alloc(0);
    let fallbackPdu = null;
    let fallbackTxId = null;
    let drainTimer = null;
    let lastUnexpectedTxId = null;

    const cleanup = () => {
      clearTimeout(timer);
      if (drainTimer) {
        clearTimeout(drainTimer);
        drainTimer = null;
      }
    };

    const succeed = (pdu) => {
      if (!isDone) {
        isDone = true;
        cleanup();
        socket.end();
        resolve(pdu);
      }
    };

    const fail = (err) => {
      if (!isDone) {
        isDone = true;
        cleanup();
        socket.destroy();
        reject(err);
      }
    };

    const timer = setTimeout(() => {
      if (fallbackPdu) {
        console.warn(`⚠️ [Modbus] Resposta desfasada 1 trama recuperada a ${startAddr} (txId=${fallbackTxId}, esperat=${txId}).`);
        return succeed(fallbackPdu);
      }
      fail(new Error(`Modbus TCP Timeout (${timeoutMs}ms)`));
    }, timeoutMs);

    nextModbusTxId = (nextModbusTxId % 65535) + 1;
    const txId = nextModbusTxId;
    const req = Buffer.alloc(12);
    req.writeUInt16BE(txId, 0);      // Transaction ID
    req.writeUInt16BE(0, 2);         // Protocol ID (0 = Modbus TCP)
    req.writeUInt16BE(6, 4);         // Longitud (6 bytes següents)
    req.writeUInt8(unitId, 6);       // Unit ID (2)
    req.writeUInt8(3, 7);            // Function code 3 (Read Holding Registers)
    req.writeUInt16BE(startAddr, 8);  // Adreça registre inici
    req.writeUInt16BE(regCount, 10);  // Quantitat de registres

    socket.connect(port, ip, () => {
      recordModbusRequest(txId, startAddr, regCount);
      socket.write(req);
    });

    socket.on('data', (data) => {
      buffer = Buffer.concat([buffer, data]);
      while (!isDone && buffer.length >= 6) {
        const mbapLen = buffer.readUInt16BE(4);
        if (mbapLen < 2 || mbapLen > 260) {
          return fail(new Error(`Modbus MBAP longitud invàlida (${mbapLen})`));
        }
        const frameLen = 6 + mbapLen;
        if (buffer.length < frameLen) {
          break;
        }
        const frame = buffer.slice(0, frameLen);
        buffer = buffer.slice(frameLen);

        const respTxId = frame.readUInt16BE(0);
        const funcCode = frame.readUInt8(7);
        const expectedBytes = regCount * 2;

        if (respTxId === txId) {
          if ((funcCode & 0x80) !== 0) {
            return fail(new Error(`Modbus Exception (codi ${frame.length >= 9 ? frame.readUInt8(8) : '?'})`));
          }
          if (funcCode !== 3) {
            return fail(new Error(`Modbus Function Code inesperat (${funcCode})`));
          }
          if (frame.length < 9) {
            return fail(new Error('Modbus frame massa curt'));
          }
          const byteCount = frame.readUInt8(8);
          if (byteCount !== expectedBytes || frame.length < 9 + byteCount) {
            return fail(new Error(`Modbus byteCount inesperat (esperat ${expectedBytes}, rebut ${byteCount})`));
          }
          return succeed(frame.slice(9, 9 + byteCount));
        }

        // Trama d'una petició anterior: no tanquem el socket per evitar quedar 1 trama enrere
        lastUnexpectedTxId = respTxId;
        if (funcCode === 3 && frame.length >= 9) {
          const byteCount = frame.readUInt8(8);
          if (byteCount === expectedBytes && frame.length >= 9 + byteCount && matchesRecentModbusRequest(respTxId, startAddr, regCount)) {
            fallbackPdu = frame.slice(9, 9 + byteCount);
            fallbackTxId = respTxId;
          }
        }
        if (!drainTimer) {
          drainTimer = setTimeout(() => {
            if (fallbackPdu) {
              console.warn(`⚠️ [Modbus] Resposta desfasada 1 trama recuperada a ${startAddr} (txId=${fallbackTxId}, esperat=${txId}).`);
              return succeed(fallbackPdu);
            }
            fail(new Error(`Modbus txId no coincideix (esperat ${txId}, rebut ${lastUnexpectedTxId})`));
          }, 800);
        }
      }
    });

    socket.on('error', (err) => fail(err));

    socket.on('close', () => {
      if (!isDone) {
        if (fallbackPdu) {
          console.warn(`⚠️ [Modbus] Resposta desfasada 1 trama recuperada al tancar a ${startAddr} (txId=${fallbackTxId}, esperat=${txId}).`);
          return succeed(fallbackPdu);
        }
        fail(new Error('Modbus socket tancat prematurament'));
      }
    });
  });
}

const isValidSunSpecSf = (sf) => Number.isInteger(sf) && sf >= -10 && sf <= 10;

async function readSunSpecBlock(startAddr, regCount, expectedModelIds, maxAttempts = 4) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const pdu = await readModbusRegisters(MODBUS_HOST, MODBUS_PORT, MODBUS_UNIT_ID, startAddr, regCount);
      const modelId = pdu.readUInt16BE(0);
      if (!expectedModelIds.includes(modelId)) {
        throw new Error(`SunSpec Model ID inesperat a ${startAddr} (esperat ${expectedModelIds.join('/')}, rebut ${modelId})`);
      }
      return pdu;
    } catch (err) {
      if (attempt < maxAttempts) {
        console.warn(`⚠️ [Modbus] Reintent ${attempt}/${maxAttempts} a ${startAddr}: ${err.message}`);
        await new Promise(r => setTimeout(r, 250));
      } else {
        throw err;
      }
    }
  }
}

async function fetchSolarEdgeDataModbus() {
  // Model SunSpec 101/103 (Inversor SolarEdge): registre 40069, 40 registres
  const inv = await readSunSpecBlock(40069, 40, [101, 103]);
  const status = inv.readUInt16BE(38 * 2);
  const isSleepingOrOff = status === 0 || status === 1 || status === 2 || status === 8;

  const pvRaw = inv.readInt16BE(14 * 2);
  const pvSf = inv.readInt16BE(15 * 2);
  let pvWatts = 0;
  if ((pvRaw === -32768 || pvSf === -32768) && isSleepingOrOff) {
    pvWatts = 0;
  } else {
    if (pvRaw === -32768 || !isValidSunSpecSf(pvSf)) {
      throw new Error(`Lectura PV invàlida (raw=${pvRaw}, sf=${pvSf})`);
    }
    pvWatts = Math.max(0, pvRaw * Math.pow(10, pvSf));
    if (!Number.isFinite(pvWatts) || pvWatts > 50000) {
      throw new Error(`Potència PV fora de rang (${pvWatts} W)`);
    }
  }

  const lifeRaw = inv.readUInt32BE(24 * 2);
  const lifeSf = inv.readInt16BE(26 * 2);
  let lifetimeKwh;
  if ((lifeRaw === 0xFFFFFFFF || lifeSf === -32768) && state.lastLifetimeKwh > 0) {
    lifetimeKwh = state.lastLifetimeKwh;
  } else {
    if (!isValidSunSpecSf(lifeSf)) {
      throw new Error(`Factor d'escala energia acumulada invàlid (sf=${lifeSf})`);
    }
    lifetimeKwh = (lifeRaw * Math.pow(10, lifeSf)) / 1000;
    if (!Number.isFinite(lifetimeKwh) || lifetimeKwh < 0) {
      throw new Error(`Energia acumulada invàlida (${lifetimeKwh} kWh)`);
    }
  }

  const prevLifetimeKwh = state.lastLifetimeKwh || 0;
  state.lastLifetimeKwh = lifetimeKwh;
  if (!state.midnightLifetimeKwh || state.midnightLifetimeKwh <= 0) {
    state.midnightLifetimeKwh = Math.max(0, lifetimeKwh - (state.energyTodayKwh || 0));
  }
  const energyTodayKwh = Math.max(0, lifetimeKwh - state.midnightLifetimeKwh);
  state.energyTodayKwh = Math.round(energyTodayKwh * 1000) / 1000;
  if (Math.abs(lifetimeKwh - prevLifetimeKwh) >= 0.001) {
    saveMemory();
  }

  // Pausa de 250ms abans de consultar el comptador (l'inversor només accepta 1 connexió Modbus concurrent)
  await new Promise(r => setTimeout(r, 250));

  // Model SunSpec 201/203/204 (Comptador d'energia xarxa): registre 40188, 30 registres
  const meter = await readSunSpecBlock(40188, 30, [201, 203, 204]);
  const gridRaw = meter.readInt16BE(18 * 2);
  const gridSf = meter.readInt16BE(22 * 2);
  if (gridRaw === -32768 || !isValidSunSpecSf(gridSf)) {
    throw new Error(`Lectura comptador xarxa invàlida (raw=${gridRaw}, sf=${gridSf})`);
  }
  const rawGridWatts = gridRaw * Math.pow(10, gridSf);
  if (!Number.isFinite(rawGridWatts) || Math.abs(rawGridWatts) > 50000) {
    throw new Error(`Potència xarxa fora de rang (${rawGridWatts} W)`);
  }
  // En aquesta instal·lació física (orientació pinces TI / comptador), el registre
  // és positiu en injectar excedent a la xarxa i negatiu en consumir de la xarxa.
  // Invertim el signe per al conveni del bot (+ comprant de xarxa, - venent excedent):
  const gridWatts = -rawGridWatts;

  // Conservació d'energia: Consum casa = Producció solar + Balanç de xarxa (+ consum xarxa, - injecció excedent)
  const loadWatts = Math.max(0, pvWatts + gridWatts);

  const pvKw = pvWatts / 1000;
  const loadKw = loadWatts / 1000;
  const gridKw = gridWatts / 1000;

  return {
    source: 'modbus',
    PV: { currentPower: pvKw },
    LOAD: { currentPower: loadKw },
    GRID: { currentPower: Math.abs(gridKw) },
    gridKwSigned: gridKw,
    inverterStatus: status,
    lifetimeKwh,
    energyTodayKwh: state.energyTodayKwh
  };
}

async function fetchSolarEdgeDataCloud() {
  if (SOLAREDGE_API_KEY === 'pega_aqui_tu_api_key' || SOLAREDGE_API_KEY === 'DEMO' || !SOLAREDGE_API_KEY) {
    return {
      source: 'demo',
      PV: { currentPower: 3.5 },
      LOAD: { currentPower: 1.2 },
      GRID: { currentPower: -2.3 },
      gridKwSigned: -2.3
    };
  }
  const url = `https://monitoringapi.solaredge.com/site/${SOLAREDGE_SITE_ID}/currentPowerFlow?api_key=${SOLAREDGE_API_KEY}`;
  const response = await axios.get(url, { timeout: 8000 });
  const flow = response.data.siteCurrentPowerFlow;
  
  const isExporting = flow.connections?.some(c => c.to?.toLowerCase() === 'grid');
  flow.gridKwSigned = isExporting ? -(flow.GRID?.currentPower || 0) : (flow.GRID?.currentPower || 0);
  flow.source = 'cloud';
  
  return flow;
}

async function fetchSolarEdgeData() {
  if (MODBUS_ENABLED) {
    try {
      const data = await fetchSolarEdgeDataModbus();
      return data;
    } catch (err) {
      console.warn(`⚠️ [Modbus] Error lectura local (${err.message}). Reintentant amb Cloud API...`);
    }
  }
  return await fetchSolarEdgeDataCloud();
}

let cachedEnergyKwh = null;
let lastEnergyFetch = 0;

async function fetchSolarOverviewEnergy(force = false) {
  if (MODBUS_ENABLED && state.energyTodayKwh !== undefined && state.energyTodayKwh !== null && state.energyTodayKwh > 0) {
    return state.energyTodayKwh;
  }
  const now = Date.now();
  if (!force && cachedEnergyKwh !== null && (now - lastEnergyFetch < 20 * 60 * 1000)) {
    return cachedEnergyKwh;
  }
  if (!SOLAREDGE_API_KEY || SOLAREDGE_API_KEY === 'DEMO') {
    return 16.07;
  }
  try {
    const url = `https://monitoringapi.solaredge.com/site/${SOLAREDGE_SITE_ID}/overview?api_key=${SOLAREDGE_API_KEY}`;
    const res = await axios.get(url, { timeout: 8000 });
    const lastDayWh = res.data?.overview?.lastDayData?.energy;
    if (lastDayWh !== undefined && lastDayWh !== null) {
      cachedEnergyKwh = lastDayWh / 1000;
      lastEnergyFetch = now;
      return cachedEnergyKwh;
    }
  } catch (err) {
    console.error('Error consultant overview de SolarEdge Cloud:', err.message);
  }
  return cachedEnergyKwh || state.energyTodayKwh || 0;
}

// ------------------------------------------------------------------------------
// Estadístiques Diàries
// ------------------------------------------------------------------------------
function updateDailyStats(pvKw, loadKw, gridKw, energyKwh) {
  if (!Number.isFinite(pvKw) || !Number.isFinite(loadKw) || !Number.isFinite(gridKw)) {
    console.warn('⚠️ [STATS] Valors no finits ignorats:', { pvKw, loadKw, gridKw });
    return;
  }
  const timeStr = new Date().toLocaleTimeString('ca-ES', { hour: '2-digit', minute: '2-digit' });
  const pvW = pvKw * 1000;
  const loadW = loadKw * 1000;
  const gridW = gridKw * 1000;

  if (pvW > state.pvMax) {
    state.pvMax = pvW;
    state.pvMaxTime = timeStr;
  }
  if (pvW > 25) {
    state.pvSum += pvW;
    state.pvCount += 1;
  }

  if (loadW > state.loadMax) {
    state.loadMax = loadW;
    state.loadMaxTime = timeStr;
  }
  state.loadSum += loadW;
  state.loadCount += 1;

  if (gridW < -10) {
    const exportW = Math.abs(gridW);
    if (exportW > state.gridExportMax) {
      state.gridExportMax = exportW;
      state.gridExportMaxTime = timeStr;
    }
  } else if (gridW > 10) {
    if (gridW > state.gridImportMax) {
      state.gridImportMax = gridW;
      state.gridImportMaxTime = timeStr;
    }
  }

  if (energyKwh !== null && energyKwh !== undefined && energyKwh > 0) {
    state.energyTodayKwh = energyKwh;
  }
}

function checkDayRollover() {
  const today = getTodayStr();
  if (state.date !== today) {
    console.log(`🌅 [ROLLOVER] Canvi de dia detectat (${state.date} -> ${today}). Reiniciant mètriques diàries.`);
    state.date = today;
    state.liveMessageId = null;
    state.summarySentDate = null;
    state.currentConsumptionTierIndex = -1;
    if (state.lastAlertMessageId) {
      queueAlertForDeletion(state.lastAlertMessageId);
    }
    state.lastAlertMessageId = null;
    state.pvMax = 0;
    state.pvMaxTime = '--:--';
    state.pvSum = 0;
    state.pvCount = 0;
    state.loadMax = 0;
    state.loadMaxTime = '--:--';
    state.loadSum = 0;
    state.loadCount = 0;
    state.gridExportMax = 0;
    state.gridExportMaxTime = '--:--';
    state.gridImportMax = 0;
    state.gridImportMaxTime = '--:--';
    state.energyTodayKwh = 0;
    if (state.lastLifetimeKwh) {
      state.midnightLifetimeKwh = state.lastLifetimeKwh;
    }
    cachedEnergyKwh = null;
    saveMemory();
  }
}

// ------------------------------------------------------------------------------
// Enviament i Gestió d'Alertes de Consum Alt (Auto-esborrat en resoldre/escalar)
// ------------------------------------------------------------------------------
function isPermanentTelegramDeleteError(err) {
  const msg = (err?.message || '').toLowerCase();
  return (
    msg.includes('message to delete not found') ||
    msg.includes("message can't be deleted") ||
    msg.includes('message_id_invalid') ||
    msg.includes('400 bad request')
  );
}

function isPermanentTelegramEditError(err) {
  if (err?.isNetworkError) return false;
  const msg = (err?.telegramDescription || err?.message || '').toLowerCase();
  if (!msg || msg.includes('message is not modified')) return false;
  return (
    msg.includes('message to edit not found') ||
    msg.includes("message can't be edited") ||
    msg.includes('message_id_invalid') ||
    msg.includes('chat not found')
  );
}

function queueAlertForDeletion(msgId) {
  if (!Number.isInteger(msgId) || msgId <= 0) return;
  if (!Array.isArray(state.pendingDeleteAlertIds)) {
    state.pendingDeleteAlertIds = [];
  }
  if (!state.pendingDeleteAlertIds.includes(msgId)) {
    state.pendingDeleteAlertIds.push(msgId);
  }
}

async function flushPendingAlertDeletes() {
  if (!Array.isArray(state.pendingDeleteAlertIds) || state.pendingDeleteAlertIds.length === 0) return;
  let changed = false;
  const snapshot = [...state.pendingDeleteAlertIds];
  for (const msgId of snapshot) {
    try {
      await bot.deleteMessage(CHAT_ID, msgId);
      state.pendingDeleteAlertIds = state.pendingDeleteAlertIds.filter((id) => id !== msgId);
      console.log(`🗑️ [ALERTA] Missatge d'alerta #${msgId} esborrat.`);
      changed = true;
    } catch (err) {
      if (isPermanentTelegramDeleteError(err)) {
        state.pendingDeleteAlertIds = state.pendingDeleteAlertIds.filter((id) => id !== msgId);
        console.log(`ℹ️ [ALERTA] Alerta #${msgId} ja no existeix o no es pot esborrar (${err.message}).`);
        changed = true;
      } else {
        console.warn(`⚠️ [ALERTA] Error temporal esborrant alerta #${msgId} (${err.message}). Es reintentarà al proper cicle.`);
      }
    }
  }
  if (changed) {
    saveMemory();
  }
}

async function sendConsumptionAlert(text) {
  const opts = { parse_mode: 'Markdown' };
  if (TELEGRAM_TOPIC_ID) opts.message_thread_id = TELEGRAM_TOPIC_ID;
  try {
    const sent = await bot.sendMessage(CHAT_ID, text, opts);
    if (sent && sent.message_id) {
      console.log(`🚨 [ALERTA] Missatge d'alerta #${sent.message_id} enviat.`);
    }
    return sent;
  } catch (err) {
    console.error("Error enviant alerta:", err.message);
    return null;
  }
}

async function deleteLastAlert() {
  if (state.lastAlertMessageId) {
    queueAlertForDeletion(state.lastAlertMessageId);
    state.lastAlertMessageId = null;
    saveMemory();
  }
  await flushPendingAlertDeletes();
}

async function checkConsumptionAlerts(pvKw, loadKw) {
  // Reintentar sempre esborrats d'alertes pendents (encara que sigui fora d'horari actiu)
  await flushPendingAlertDeletes();

  // Només actiu durant la finestra de monitoratge (07:00 a 21:00)
  if (!isMonitoringActive()) return;

  const pvW = pvKw * 1000;
  const loadW = loadKw * 1000;
  // Diferència de consum per sobre de la generació solar
  const deficitW = Math.round(loadW - pvW);

  // Si el consum torna a estar per sota de 500W (resolt)
  if (deficitW < 500) {
    if (
      (state.currentConsumptionTierIndex !== undefined && state.currentConsumptionTierIndex >= 0) ||
      state.lastAlertMessageId ||
      (state.pendingDeleteAlertIds && state.pendingDeleteAlertIds.length > 0)
    ) {
      // Esborrem l'alerta de missatge anterior perquè ja està resolta
      await deleteLastAlert();
      state.currentConsumptionTierIndex = -1;
      saveMemory();
    }
    return;
  }

  // Determinar l'esglaó més alt superat
  let tierIndex = -1;
  for (let i = CONSUMPTION_THRESHOLDS.length - 1; i >= 0; i--) {
    if (deficitW >= CONSUMPTION_THRESHOLDS[i]) {
      tierIndex = i;
      break;
    }
  }

  const prevIndex = state.currentConsumptionTierIndex ?? -1;

  // Si ha pujat d'esglaó (escalada): esborrem l'anterior i enviem el nou esglaó
  if (tierIndex > prevIndex) {
    await deleteLastAlert();

    const threshold = CONSUMPTION_THRESHOLDS[tierIndex];
    const sent = await sendConsumptionAlert(
      `🚨 *Alerta de Consum Alt!*\n` +
      `S'estan gastant *${deficitW} W* més del que produeixen les plaques (esglaó: *${threshold} W*).\n\n` +
      `⚡ Producció solar: *${pvW.toFixed(0)} W*\n` +
      `🏠 Consum casa: *${loadW.toFixed(0)} W*\n` +
      `🔌 Comprant de la xarxa: *${deficitW} W*`
    );
    if (sent && sent.message_id) {
      state.lastAlertMessageId = sent.message_id;
      state.currentConsumptionTierIndex = tierIndex;
    }
    saveMemory();
  } else if (tierIndex < prevIndex) {
    // Si ha baixat d'esglaó però encara > 500W, editem el missatge existent sense generar noves notificacions sonores
    const threshold = CONSUMPTION_THRESHOLDS[tierIndex];
    const text = `⚠️ *Consum en descens (encara alt):*\n` +
      `S'estan gastant *${deficitW} W* per sobre de la generació solar (esglaó: *${threshold} W*).\n\n` +
      `⚡ Solar: *${pvW.toFixed(0)} W* | 🏠 Consum: *${loadW.toFixed(0)} W*`;

    if (state.lastAlertMessageId) {
      try {
        await bot.editMessageText(text, {
          chat_id: CHAT_ID,
          message_id: state.lastAlertMessageId,
          parse_mode: 'Markdown'
        });
        state.currentConsumptionTierIndex = tierIndex;
        saveMemory();
      } catch (err) {
        if ((err.message || '').toLowerCase().includes('message is not modified')) {
          state.currentConsumptionTierIndex = tierIndex;
          saveMemory();
        } else if (isPermanentTelegramEditError(err)) {
          await deleteLastAlert();
          const sent = await sendConsumptionAlert(text);
          if (sent && sent.message_id) {
            state.lastAlertMessageId = sent.message_id;
            state.currentConsumptionTierIndex = tierIndex;
          }
          saveMemory();
        } else {
          console.warn(`⚠️ [ALERTA] Error temporal editant alerta #${state.lastAlertMessageId} (${err.message}). Es manté i es reintentarà al proper cicle.`);
        }
      }
    } else {
      const sent = await sendConsumptionAlert(text);
      if (sent && sent.message_id) {
        state.lastAlertMessageId = sent.message_id;
        state.currentConsumptionTierIndex = tierIndex;
      }
      saveMemory();
    }
  }
}

// ------------------------------------------------------------------------------
// Utilitats Telegram Rich Messages (Bot API 10.1+)
// ------------------------------------------------------------------------------
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatTableTime(timeStr) {
  if (!timeStr) return '—';
  const match = String(timeStr).match(/\d{1,2}:\d{2}/);
  if (match) {
    const [h, m] = match[0].split(':');
    return `${h.padStart(2, '0')}:${m}`;
  }
  return '—';
}

function formatValueWithUnit(value, unit) {
  // Espai no separable (NBSP) per evitar que la unitat (W, kWh, W/m², h) salti a una línia inferior al mòbil
  return `${value}\u00A0${unit}`;
}

function buildRichHtmlTable(caption, headers, rows) {
  const headerCells = headers
    .map(([label, align]) => `<th align="${align}">${escapeHtml(label)}</th>`)
    .join('');

  const bodyRows = rows.map((row) => {
    const cells = row
      .map(([content, align, isBold]) => {
        const safe = escapeHtml(content);
        const formatted = isBold && content !== '—' ? `<b>${safe}</b>` : safe;
        return `<td align="${align}">${formatted}</td>`;
      })
      .join('');
    return `<tr>${cells}</tr>`;
  });

  return [
    `<table bordered striped compact>`,
    `<caption><b>${escapeHtml(caption)}</b></caption>`,
    `<tr>${headerCells}</tr>`,
    ...bodyRows,
    `</table>`
  ].join('\n');
}

// Agent HTTPS IPv4-only sense keep-alive per evitar AggregateError (IPv6 ENETUNREACH a Docker)
// i sockets keep-alive tancats per Telegram just al cicle de 60s (ECONNRESET)
const telegramHttpsAgent = new https.Agent({
  family: 4,
  keepAlive: false
});

function extractTelegramError(err, method) {
  const tgDesc = err?.response?.data?.description;
  const status = err?.response?.status;
  if (tgDesc) {
    const wrapped = new Error(`Telegram ${method} (${status}): ${tgDesc}`);
    wrapped.statusCode = status;
    wrapped.telegramDescription = tgDesc;
    return wrapped;
  }
  const nested = Array.isArray(err?.errors)
    ? err.errors.map((e) => e?.code || e?.message || String(e)).filter(Boolean).join('; ')
    : '';
  const detail = [err?.code, err?.message, nested].filter(Boolean).join(' | ') || 'Unknown network error';
  const wrapped = new Error(`Network ${method} error: ${detail}`);
  wrapped.isNetworkError = true;
  wrapped.code = err?.code;
  return wrapped;
}

async function sendTelegramRichMessage(chatId, html, threadId = null, replyMarkup = null) {
  const payload = {
    chat_id: chatId,
    rich_message: { html }
  };
  if (threadId) payload.message_thread_id = threadId;
  if (replyMarkup) payload.reply_markup = replyMarkup;

  try {
    const response = await axios.post(
      `https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendRichMessage`,
      payload,
      { httpsAgent: telegramHttpsAgent, timeout: 15000 }
    );
    if (!response.data || !response.data.ok) {
      throw new Error(`Telegram sendRichMessage error: ${JSON.stringify(response.data)}`);
    }
    return response.data.result;
  } catch (err) {
    throw extractTelegramError(err, 'sendRichMessage');
  }
}

async function editTelegramRichMessage(chatId, messageId, html, replyMarkup = null) {
  const payload = {
    chat_id: chatId,
    message_id: messageId,
    rich_message: { html }
  };
  if (replyMarkup) payload.reply_markup = replyMarkup;

  try {
    const response = await axios.post(
      `https://api.telegram.org/bot${TELEGRAM_TOKEN}/editMessageText`,
      payload,
      { httpsAgent: telegramHttpsAgent, timeout: 15000 }
    );
    if (!response.data || !response.data.ok) {
      throw new Error(`Telegram editMessageText error: ${JSON.stringify(response.data)}`);
    }
    return response.data.result;
  } catch (err) {
    throw extractTelegramError(err, 'editMessageText');
  }
}

function formatLiveDashboard(pvKw, loadKw, gridKw, cumulusData, energyToday, source = 'modbus') {
  const pvW = Math.round(pvKw * 1000);
  const loadW = Math.round(loadKw * 1000);
  const gridW = Math.round(gridKw * 1000);

  let gridPowerStr = formatValueWithUnit(0, 'W');
  let gridStateStr = '100%\u00A0⚖️';
  if (gridKw < -0.01) {
    gridPowerStr = formatValueWithUnit(Math.abs(gridW), 'W');
    gridStateStr = 'Venent\u00A0📉';
  } else if (gridKw > 0.01) {
    gridPowerStr = formatValueWithUnit(gridW, 'W');
    gridStateStr = 'Comprant\u00A0💸';
  }

  const daylightWindow = getDaylightWindow();
  const sky = getSkyCondition(cumulusData.SolarRad, cumulusData.CurrentSolarMax, daylightWindow.sunriseStr, daylightWindow.sunsetStr);
  const timeStr = new Date().toLocaleTimeString('ca-ES', { hour: '2-digit', minute: '2-digit' });

  const liveTable = buildRichHtmlTable(
    '⚡ Potència en Directe',
    [['Concepte', 'left'], ['Potència', 'right'], ['Estat', 'center']],
    [
      [['⚡ Solar', 'left', false], [formatValueWithUnit(pvW, 'W'), 'right', true], [formatValueWithUnit(pvKw.toFixed(2), 'kW'), 'center', false]],
      [['🏠 Casa', 'left', false], [formatValueWithUnit(loadW, 'W'), 'right', true], [formatValueWithUnit(loadKw.toFixed(2), 'kW'), 'center', false]],
      [['🔌 Xarxa', 'left', false], [gridPowerStr, 'right', true], [gridStateStr, 'center', false]]
    ]
  );

  const todayRows = [];
  if (energyToday !== null && energyToday !== undefined) {
    todayRows.push([['Energia', 'left', false], [formatValueWithUnit(Number(energyToday).toFixed(2), 'kWh'), 'right', true], ['—', 'center', false]]);
  }
  todayRows.push([['Pic solar', 'left', false], [formatValueWithUnit(state.pvMax.toFixed(0), 'W'), 'right', true], [formatTableTime(state.pvMaxTime), 'center', false]]);
  todayRows.push([['Pic consum', 'left', false], [formatValueWithUnit(state.loadMax.toFixed(0), 'W'), 'right', true], [formatTableTime(state.loadMaxTime), 'center', false]]);
  if (state.gridExportMax > 0) {
    todayRows.push([['Màx. venut', 'left', false], [formatValueWithUnit(state.gridExportMax.toFixed(0), 'W'), 'right', true], [formatTableTime(state.gridExportMaxTime), 'center', false]]);
  }

  const todayTable = buildRichHtmlTable(
    "📊 Balanç d'Avui",
    [['Concepte', 'left'], ['Valor', 'right'], ['Hora', 'center']],
    todayRows
  );

  const meteoRows = [];
  if (cumulusData.SolarRad !== undefined && cumulusData.SolarRad !== null) {
    meteoRows.push([['Radiació', 'left', false], [formatValueWithUnit(cumulusData.SolarRad, 'W/m²'), 'right', true], ['Ara', 'center', false]]);
  }
  if (cumulusData.HighSolarRadToday !== undefined && cumulusData.HighSolarRadToday !== null && cumulusData.HighSolarRadToday !== '') {
    meteoRows.push([['Radiació màx.', 'left', false], [formatValueWithUnit(cumulusData.HighSolarRadToday, 'W/m²'), 'right', true], [formatTableTime(cumulusData.HighSolarRadTodayTime), 'center', false]]);
  }
  if (cumulusData.SunshineHours !== undefined && cumulusData.SunshineHours !== null) {
    meteoRows.push([['Hores de sol', 'left', false], [formatValueWithUnit(cumulusData.SunshineHours, 'h'), 'right', true], ['—', 'center', false]]);
  }
  meteoRows.push([['🌅 Sortida', 'left', false], ['—', 'right', false], [formatTableTime(daylightWindow.sunriseStr), 'center', true]]);
  meteoRows.push([['🌇 Posta', 'left', false], ['—', 'right', false], [formatTableTime(daylightWindow.sunsetStr), 'center', true]]);

  const meteoTable = buildRichHtmlTable(
    '☀️ Meteorologia (Davis VP2)',
    [['Paràmetre', 'left'], ['Valor', 'right'], ['Hora', 'center']],
    meteoRows
  );

  return [
    `<h3>☀️ PANELL SOLAR EN DIRECTE</h3>`,
    `<p><b>${escapeHtml(sky.status)}</b> · <i>${escapeHtml(sky.desc)}</i></p>`,
    liveTable,
    todayTable,
    meteoTable,
    `<footer>🔄 Actualitzat a les ${escapeHtml(timeStr)}</footer>`
  ].join('\n');
}

// ------------------------------------------------------------------------------
// Actualització del Panell en Directe
// ------------------------------------------------------------------------------
async function updateLiveDashboard(forceNew = false) {
  try {
    checkDayRollover();
    await flushPendingAlertDeletes();

    const flow = await fetchSolarEdgeData();
    if (!flow) return;

    const pvKw = flow.PV?.currentPower || 0;
    const loadKw = flow.LOAD?.currentPower || 0;
    const gridKw = flow.gridKwSigned !== undefined ? flow.gridKwSigned : (flow.GRID?.currentPower || 0);

    if (!Number.isFinite(pvKw) || !Number.isFinite(loadKw) || !Number.isFinite(gridKw)) {
      console.warn('⚠️ [LIVE] Lectura amb valors no finits descartada:', { pvKw, loadKw, gridKw });
      return;
    }

    // Energia acumulada avui (de Modbus o fallback a Cloud overview)
    const energyKwh = flow.energyTodayKwh !== undefined ? flow.energyTodayKwh : await fetchSolarOverviewEnergy();

    // Publicar a MQTT (ininterromput 24/7, incloent energia d'avui)
    publishSolarToMqtt(pvKw * 1000, loadKw * 1000, gridKw * 1000, energyKwh);

    // Si estem fora de l'horari actiu (21:00 a 07:00), aturem les edicions a Telegram
    if (!isMonitoringActive() && !forceNew) {
      return;
    }

    // Comprovació d'alertes de consum esglaonat (500W -> 2000W)
    await checkConsumptionAlerts(pvKw, loadKw);

    // Dades meteorològiques
    const cumulus = await fetchCumulusRaw();

    // Actualitzar estadístiques del dia
    updateDailyStats(pvKw, loadKw, gridKw, energyKwh);

    // Format Rich HTML (3 taules natives)
    const richHtml = formatLiveDashboard(pvKw, loadKw, gridKw, cumulus, energyKwh, flow.source);

    if (forceNew && state.liveMessageId) {
      try {
        await bot.deleteMessage(CHAT_ID, state.liveMessageId);
        console.log(`🧹 [LIVE] Panell viu #${state.liveMessageId} esborrat per forceNew.`);
      } catch (delErr) {
        // Ignorar si ja no existia
      }
      state.liveMessageId = null;
    }

    if (state.liveMessageId && !forceNew) {
      try {
        await editTelegramRichMessage(CHAT_ID, state.liveMessageId, richHtml, liveDashboardButtons.reply_markup);
        saveMemory();
        console.log(`🔄 [LIVE] Panell actualitzat (#${state.liveMessageId}) a les ${new Date().toLocaleTimeString('ca-ES')} (PV: ${(pvKw*1000).toFixed(0)}W, Casa: ${(loadKw*1000).toFixed(0)}W, Xarxa: ${(gridKw*1000).toFixed(0)}W).`);
        return;
      } catch (err) {
        const desc = err.message || '';
        if (desc.toLowerCase().includes('message is not modified')) {
          return;
        }

        // Només recreem el panell si Telegram confirma un error permanent d'edició
        // (p. ex. missatge esborrat manualment o massa antic). Qualsevol error de xarxa,
        // AggregateError, ECONNRESET, timeout, 429 o 5xx manté el panell viu actual!
        if (!isPermanentTelegramEditError(err)) {
          console.warn(`⚠️ [LIVE] Error temporal editant el missatge #${state.liveMessageId} (${desc || 'sense detall'}). Es manté el panell i es reintentarà al proper cicle.`);
          return;
        }

        const oldLiveId = state.liveMessageId;
        console.log(`⚠️ [LIVE] Error permanent de Telegram editant missatge #${oldLiveId}: ${desc}. Netejant l'antic i creant-ne un de nou...`);
        try {
          await bot.deleteMessage(CHAT_ID, oldLiveId);
          console.log(`🧹 [LIVE] Panell antic #${oldLiveId} esborrat abans de recrear.`);
        } catch (delErr) {
          if (!isPermanentTelegramDeleteError(delErr)) {
            console.warn(`⚠️ [LIVE] Error temporal esborrant panell antic #${oldLiveId} (${delErr.message}). En cua per reintentar.`);
            queueAlertForDeletion(oldLiveId);
          }
        }
        state.liveMessageId = null;
        saveMemory();
      }
    }

    // Si no hi havia missatge previ o Telegram ha confirmat que no es pot editar, enviem-ne un de nou
    const sent = await sendTelegramRichMessage(CHAT_ID, richHtml, TELEGRAM_TOPIC_ID, liveDashboardButtons.reply_markup);
    state.liveMessageId = sent.message_id;
    saveMemory();
    console.log(`✨ [LIVE] Nou panell solar creat (#${sent.message_id}) al tema ${TELEGRAM_TOPIC_ID || 'general'}.`);

  } catch (error) {
    console.error('Error al actualitzar live dashboard:', error.message);
  }
}

// ------------------------------------------------------------------------------
// Resum Diari al Final del Dia (Posta de Sol) - Telegram Rich Messages (Bot API 10.1+)
// ------------------------------------------------------------------------------

function formatDailySummaryRichHtml({
  dateStr,
  energyKwh,
  pvMaxW,
  pvMaxTime,
  avgPvW,
  loadMaxW,
  loadMaxTime,
  avgLoadW,
  gridExportMaxW,
  gridExportMaxTime,
  gridImportMaxW,
  gridImportMaxTime,
  sunshineHours,
  highSolarRad,
  highSolarRadTime,
  sunriseStr,
  sunsetStr,
  nextSunrise
}) {
  const solarTable = buildRichHtmlTable(
    '⚡ Producció Solar',
    [['Concepte', 'left'], ['Valor', 'right'], ['Hora', 'center']],
    [
      [['Energia', 'left', false], [formatValueWithUnit(Number(energyKwh || 0).toFixed(2), 'kWh'), 'right', true], ['—', 'center', false]],
      [['Pic solar', 'left', false], [formatValueWithUnit(Number(pvMaxW || 0).toFixed(0), 'W'), 'right', true], [formatTableTime(pvMaxTime), 'center', false]],
      [['Mitjana', 'left', false], [formatValueWithUnit(Number(avgPvW || 0).toFixed(0), 'W'), 'right', true], ['—', 'center', false]]
    ]
  );

  const loadGridTable = buildRichHtmlTable(
    '🏠 Consum i Balanç Xarxa',
    [['Concepte', 'left'], ['Valor', 'right'], ['Hora', 'center']],
    [
      [['Pic consum', 'left', false], [formatValueWithUnit(Number(loadMaxW || 0).toFixed(0), 'W'), 'right', true], [formatTableTime(loadMaxTime), 'center', false]],
      [['Mitjana', 'left', false], [formatValueWithUnit(Number(avgLoadW || 0).toFixed(0), 'W'), 'right', true], ['—', 'center', false]],
      [['Màx. venut', 'left', false], [formatValueWithUnit(Number(gridExportMaxW || 0).toFixed(0), 'W'), 'right', true], [formatTableTime(gridExportMaxTime), 'center', false]],
      [['Màx. comprat', 'left', false], [formatValueWithUnit(Number(gridImportMaxW || 0).toFixed(0), 'W'), 'right', true], [formatTableTime(gridImportMaxTime), 'center', false]]
    ]
  );

  const radValue = highSolarRad !== undefined && highSolarRad !== null && highSolarRad !== '' && highSolarRad !== '--'
    ? formatValueWithUnit(highSolarRad, 'W/m²')
    : '—';

  const meteoTable = buildRichHtmlTable(
    '☀️ Meteorologia (Davis VP2)',
    [['Paràmetre', 'left'], ['Valor', 'right'], ['Hora', 'center']],
    [
      [['Hores de sol', 'left', false], [formatValueWithUnit(sunshineHours || '0.0', 'h'), 'right', true], ['—', 'center', false]],
      [['Radiació màx.', 'left', false], [radValue, 'right', true], [formatTableTime(highSolarRadTime), 'center', false]],
      [['🌅 Sortida', 'left', false], ['—', 'right', false], [formatTableTime(sunriseStr), 'center', true]],
      [['🌇 Posta', 'left', false], ['—', 'right', false], [formatTableTime(sunsetStr), 'center', true]]
    ]
  );

  return [
    `<h3>📋 RESUM DIARI DE GENERACIÓ SOLAR</h3>`,
    `<p>📅 Data: <b>${escapeHtml(dateStr)}</b></p>`,
    solarTable,
    loadGridTable,
    meteoTable,
    `<footer>🌙 Posta de sol completada. Monitoratge pausat fins a la sortida de sol (~${escapeHtml(nextSunrise)} h). Bona nit!</footer>`
  ].join('\n');
}

async function sendDailySummary(daylightWindow) {
  try {
    await deleteLastAlert();

    const cumulus = await fetchCumulusRaw();
    const energyKwh = await fetchSolarOverviewEnergy(true);

    const avgPv = state.pvCount > 0 ? (state.pvSum / state.pvCount).toFixed(0) : 0;
    const avgLoad = state.loadCount > 0 ? (state.loadSum / state.loadCount).toFixed(0) : 0;

    const todayStr = new Date().toLocaleDateString('ca-ES', { day: '2-digit', month: '2-digit', year: 'numeric' });

    // Càlcul de la sortida de sol de demà per a la informació de repòs nocturn
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    const tomorrowWindow = getDaylightWindow(tomorrow);
    const nextSunrise = tomorrowWindow ? tomorrowWindow.sunriseStr : (daylightWindow ? daylightWindow.sunriseStr : '07:30');

    const richHtml = formatDailySummaryRichHtml({
      dateStr: todayStr,
      energyKwh: energyKwh ? energyKwh : (state.energyTodayKwh || 0),
      pvMaxW: state.pvMax,
      pvMaxTime: state.pvMaxTime,
      avgPvW: avgPv,
      loadMaxW: state.loadMax,
      loadMaxTime: state.loadMaxTime,
      avgLoadW: avgLoad,
      gridExportMaxW: state.gridExportMax,
      gridExportMaxTime: state.gridExportMaxTime,
      gridImportMaxW: state.gridImportMax,
      gridImportMaxTime: state.gridImportMaxTime,
      sunshineHours: cumulus.SunshineHours || '0.0',
      highSolarRad: cumulus.HighSolarRadToday || '--',
      highSolarRadTime: cumulus.HighSolarRadTodayTime || '--',
      sunriseStr: daylightWindow?.sunriseStr || cumulus.Sunrise || '--:--',
      sunsetStr: daylightWindow?.sunsetStr || cumulus.Sunset || '--:--',
      nextSunrise
    });

    const sentSummary = await sendTelegramRichMessage(CHAT_ID, richHtml, TELEGRAM_TOPIC_ID);
    console.log(`📊 [SUMMARY] Resum diari de generació enviat correctament (#${sentSummary.message_id}, Rich Message) després de la posta de sol (${daylightWindow?.sunsetStr || 'vespre'}).`);

    // Esborra el panell viu que s'anava actualitzant cada minut per deixar el xat net amb només el resum
    if (state.liveMessageId) {
      const oldLiveId = state.liveMessageId;
      try {
        await bot.deleteMessage(CHAT_ID, oldLiveId);
        console.log(`🧹 [LIVE] Panell viu #${oldLiveId} esborrat correctament per deixar el xat net.`);
      } catch (delErr) {
        console.warn(`⚠️ [LIVE] No s'ha pogut esborrar el panell viu #${oldLiveId}:`, delErr.message);
        if (!isPermanentTelegramDeleteError(delErr)) {
          queueAlertForDeletion(oldLiveId);
        }
      }
      state.liveMessageId = null;
      saveMemory();
    }
  } catch (err) {
    console.error('Error enviant el resum diari:', err.message);
  }
}

async function checkDailySummary() {
  const now = new Date();
  const todayStr = getTodayStr();
  const nowMins = now.getHours() * 60 + now.getMinutes();
  const daylightWindow = getDaylightWindow(now);

  // Enviar un cop superat el final de la finestra de llum solar (posta de sol + marge de crepuscle)
  if (nowMins >= daylightWindow.endMins && state.summarySentDate !== todayStr) {
    await sendDailySummary(daylightWindow);
    state.summarySentDate = todayStr;
    saveMemory();
  }
}

// ------------------------------------------------------------------------------
// Cicle Principal de Monitorització
// ------------------------------------------------------------------------------
async function mainCycle() {
  await updateLiveDashboard();
  await checkDailySummary();
}

// ------------------------------------------------------------------------------
// Comandes de Telegram sota Demanda
// ------------------------------------------------------------------------------
async function sendEstatMessage(chatId, threadId) {
  try {
    const data = await fetchSolarEdgeData();
    const pv = (data.PV?.currentPower || 0) * 1000;
    const load = (data.LOAD?.currentPower || 0) * 1000;
    const grid = (data.gridKwSigned !== undefined ? data.gridKwSigned : (data.GRID?.currentPower || 0)) * 1000;
    const energyToday = data.energyTodayKwh !== undefined ? data.energyTodayKwh : state.energyTodayKwh;
    
    publishSolarToMqtt(pv, load, grid, energyToday);

    let text = `☀️ *Estat actual de les plaques:*\n\n`;
    text += `⚡ Generació solar: *${pv.toFixed(0)} W*\n`;
    text += `🏠 Consum casa: *${load.toFixed(0)} W*\n`;
    text += `🔌 Xarxa elèctrica: *${Math.abs(grid).toFixed(0)} W* ${grid >= 0 ? '(Comprant 💸)' : '(Venent excedent 📉)'}\n`;
    if (energyToday !== undefined && energyToday !== null) {
      text += `📊 Energia generada avui: *${Number(energyToday).toFixed(2)} kWh*\n`;
    }
    text += `\n🕒 _Hora: ${new Date().toLocaleTimeString('ca-ES')}_`;
    
    const opts = { parse_mode: 'Markdown', ...actionButtons };
    if (threadId) opts.message_thread_id = threadId;
    bot.sendMessage(chatId, text, opts).catch(err => console.error(err));
  } catch (err) {
    const opts = { parse_mode: 'Markdown' };
    if (threadId) opts.message_thread_id = threadId;
    bot.sendMessage(chatId, `⚠️ Error en consultar telemetria solar: ${err.message}`, opts).catch(err => console.error(err));
  }
}

function sendClimaMessage(chatId, threadId) {
  const c = weatherState;
  const hora = c.last_update ? c.last_update.toLocaleTimeString('ca-ES') : 'Sense dades encara';

  let text = `🌤 *Estació Meteorològica Davis Vantage Pro2*\n\n`;
  text += `🌡 Temperatura: *${c.temperatura} °C*\n`;
  text += `💧 Humitat: *${c.humedad} %*\n`;
  text += `💨 Vent: *${c.viento_velocidad} km/h* (${c.viento_direccion}°)\n`;
  text += `🌧️ Pluja avui: *${c.lluvia_hoy} mm*\n`;
  text += `🧭 Pressió: *${c.presion} hPa*\n`;
  if (c.radiacion_solar) text += `☀️ Radiació solar: *${c.radiacion_solar} W/m²*\n`;
  if (c.uv) text += `🟣 Índex UV: *${c.uv}*\n`;
  text += `\n🕒 _Última actualització: ${hora}_`;

  const opts = { parse_mode: 'Markdown', ...actionButtons };
  if (threadId) opts.message_thread_id = threadId;
  bot.sendMessage(chatId, text, opts).catch(err => console.error(err));
}

bot.onText(/\/(estado|estat|solar)/, (msg) => {
  sendEstatMessage(msg.chat.id, msg.message_thread_id);
});

bot.onText(/\/(clima|temps|estacio)/, (msg) => {
  sendClimaMessage(msg.chat.id, msg.message_thread_id);
});

bot.onText(/\/(id|info)/, (msg) => {
  const chatId = msg.chat.id;
  const threadId = msg.message_thread_id;
  const opts = { parse_mode: 'Markdown' };
  if (threadId) opts.message_thread_id = threadId;
  const text = `ℹ️ *Identificadors d'aquest canal/tema:*\n\n` +
               `🔹 *Chat ID:* \`${chatId}\`\n` +
               `🔹 *Topic ID (Thread):* \`${threadId || 'General (Sense tema)'}\``;
  bot.sendMessage(chatId, text, opts).catch(err => console.error(err));
});

bot.onText(/\/testalerta/, async (msg) => {
  const chatId = msg.chat.id;
  const threadId = msg.message_thread_id;
  const opts = { parse_mode: 'Markdown' };
  if (threadId) opts.message_thread_id = threadId;

  console.log(`🧪 [TEST] Llançant alerta de consum alt de prova per petició de l'usuari.`);
  const alertSent = await bot.sendMessage(
    chatId,
    `🚨 *[PROVA] Alerta de Consum Alt Simulat!*\n` +
    `S'estan gastant *1.250 W* més del que produeixen les plaques (esglaó: *1.200 W*).\n\n` +
    `⚡ Producció solar: *180 W*\n` +
    `🏠 Consum casa: *1.430 W*\n` +
    `🔌 Comprant de la xarxa: *1.250 W*\n\n` +
    `⏱ _Aquest missatge de prova s'auto-esborrarà d'aquí a 15 segons per simular la normalització del consum._`,
    opts
  );

  setTimeout(async () => {
    try {
      if (alertSent && alertSent.message_id) {
        await bot.deleteMessage(chatId, alertSent.message_id);
        console.log(`🧹 [TEST] Alerta de prova esborrada.`);
        const resSent = await bot.sendMessage(chatId, `✅ *[PROVA] Consum normalitzat!* L'alerta anterior s'ha auto-esborrat correctament per mantenir el xat net.`, opts);
        setTimeout(() => bot.deleteMessage(chatId, resSent.message_id).catch(() => {}), 10000);
      }
    } catch (e) {}
  }, 15000);
});

bot.onText(/\/testresum/, async (msg) => {
  console.log(`🧪 [TEST] Llançant resum diari de prova.`);
  const w = getDaylightWindow();
  await sendDailySummary(w);
});

// Gestor de botons interactius
bot.on('callback_query', async (query) => {
  const chatId = query.message.chat.id;
  const threadId = query.message.message_thread_id;
  const data = query.data;

  if (data === 'cmd_refresh_live') {
    bot.answerCallbackQuery(query.id, { text: '🔄 Actualitzant dades solars...' }).catch(() => {});
    await updateLiveDashboard(false);
  } else if (data === 'cmd_estat') {
    bot.answerCallbackQuery(query.id).catch(() => {});
    await sendEstatMessage(chatId, threadId);
  } else if (data === 'cmd_clima') {
    bot.answerCallbackQuery(query.id).catch(() => {});
    sendClimaMessage(chatId, threadId);
  }
});

// ------------------------------------------------------------------------------
// Inicialització
// ------------------------------------------------------------------------------
if (!TELEGRAM_TOKEN || !CHAT_ID) {
  console.log('⚠️ Falten dades vitals (Token o Chat ID) a l\'arxiu .env.');
} else {
  const todayWindow = getDaylightWindow();
  console.log(`🤖 Bot de SolarEdge iniciat. Horari dinàmic de llum: ${todayWindow.sunriseStr}h a ${todayWindow.sunsetStr}h (monitoratge actiu: ${todayWindow.startStr}h a ${todayWindow.endStr}h). Cicle cada ${POLL_INTERVAL_MS / 60000} min.`);

  mainCycle();
  setInterval(mainCycle, POLL_INTERVAL_MS);

  fetchWeatherFromCumulus();
  setInterval(fetchWeatherFromCumulus, 30000);
}
