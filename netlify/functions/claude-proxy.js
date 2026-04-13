const Anthropic = require('@anthropic-ai/sdk');

// Simple in-memory rate limiter (resets on cold start)
const ipRequests = new Map();
const RATE_LIMIT = 20;       // max requests per window
const RATE_WINDOW = 60000;   // 1 minute window

function isRateLimited(ip) {
  const now = Date.now();
  const entry = ipRequests.get(ip) || { count: 0, start: now };
  if (now - entry.start > RATE_WINDOW) {
    ipRequests.set(ip, { count: 1, start: now });
    return false;
  }
  if (entry.count >= RATE_LIMIT) return true;
  entry.count++;
  ipRequests.set(ip, entry);
  return false;
}

exports.handler = async (event) => {
  const headers = {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': process.env.ALLOWED_ORIGIN || '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS'
  };

  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers, body: '' };
  }

  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers, body: JSON.stringify({ error: 'Method not allowed' }) };
  }

  // Rate limiting
  const ip = event.headers['x-forwarded-for']?.split(',')[0]?.trim() || 'unknown';
  if (isRateLimited(ip)) {
    return { statusCode: 429, headers, body: JSON.stringify({ error: 'Demasiadas solicitudes. Intenta en un minuto.' }) };
  }

  if (!process.env.CLAUDE_API_KEY) {
    return { statusCode: 500, headers, body: JSON.stringify({ error: 'API key no configurada en Netlify.' }) };
  }

  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return { statusCode: 400, headers, body: JSON.stringify({ error: 'JSON inválido' }) };
  }

  const { fileBase64, mediaType, extractionType } = body;

  if (!fileBase64 || !mediaType) {
    return { statusCode: 400, headers, body: JSON.stringify({ error: 'fileBase64 y mediaType son requeridos' }) };
  }

  const allowedTypes = ['application/pdf', 'image/png', 'image/jpeg', 'image/webp'];
  if (!allowedTypes.includes(mediaType)) {
    return { statusCode: 400, headers, body: JSON.stringify({ error: 'Tipo de archivo no permitido' }) };
  }

  // Validate base64 size (max ~13MB encoded = ~10MB file)
  if (fileBase64.length > 14 * 1024 * 1024) {
    return { statusCode: 400, headers, body: JSON.stringify({ error: 'Archivo demasiado grande' }) };
  }

  const prompts = {
    project: `Analiza este documento topográfico o catastral colombiano y extrae los datos en JSON puro (sin markdown):
{
  "name": "nombre del predio o proyecto si aparece",
  "catastral_code": "código catastral (ej: 50N-20239468)",
  "municipality": "municipio",
  "department": "departamento",
  "client_name": "nombre del propietario o cliente",
  "client_email": "email si aparece o null",
  "local_norm": "resolución o normativa mencionada o null",
  "area_ha": "área en hectáreas como número o null",
  "notes": "observaciones relevantes breves"
}
Responde SOLO con el JSON. Si un campo no aparece usa null.`,

    coordinates: `Extrae las coordenadas o vértices de este documento topográfico en JSON puro (sin markdown):
{
  "vertices": [
    {"name": "nombre del punto", "norte": 0.000, "este": 0.000}
  ],
  "sistema": "sistema de coordenadas mencionado o MAGNA-SIRGAS",
  "escala": "escala si aparece o null"
}
Responde SOLO con el JSON. Si no hay coordenadas retorna {"vertices":[]}.`
  };

  const prompt = prompts[extractionType] || prompts.project;

  try {
    const client = new Anthropic({ apiKey: process.env.CLAUDE_API_KEY });

    // Build content block: PDF uses 'document', images use 'image'
    const contentBlock = mediaType === 'application/pdf'
      ? { type: 'document', source: { type: 'base64', media_type: mediaType, data: fileBase64 } }
      : { type: 'image', source: { type: 'base64', media_type: mediaType, data: fileBase64 } };

    const message = await client.messages.create({
      model: 'claude-opus-4-6',
      max_tokens: 1024,
      messages: [{
        role: 'user',
        content: [contentBlock, { type: 'text', text: prompt }]
      }]
    });

    const text = message.content[0]?.text || '{}';
    let parsed;
    try {
      // Strip possible markdown code fences
      const clean = text.replace(/^```[a-z]*\n?/i, '').replace(/\n?```$/,'').trim();
      parsed = JSON.parse(clean);
    } catch {
      parsed = { raw: text, parse_error: true };
    }

    return { statusCode: 200, headers, body: JSON.stringify(parsed) };

  } catch (error) {
    console.error('Claude API error:', error.message);
    return {
      statusCode: 502,
      headers,
      body: JSON.stringify({ error: 'Error al consultar la IA: ' + error.message })
    };
  }
};
