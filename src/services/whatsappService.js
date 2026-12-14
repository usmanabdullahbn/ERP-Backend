function normalizeWhatsAppNumber(value) {
  if (!value) return '';

  let digits = String(value).trim();
  digits = digits.replace(/\s+/g, '').replace(/[^\d+]/g, '');

  if (!digits) return '';
  if (digits.startsWith('00')) return `+${digits.slice(2)}`;
  if (digits.startsWith('+')) return digits;
  if (digits.startsWith('0')) return `+92${digits.slice(1)}`;
  if (digits.length === 10) return `+92${digits}`;
  return `+${digits}`;
}

async function sendWhatsAppMessage(to, body) {
  const accessToken = process.env.WHATSAPP_ACCESS_TOKEN;
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;

  if (!accessToken || !phoneNumberId) {
    console.error('[whatsapp] cannot send, access token or phone number ID missing');
    return { ok: false, error: 'WhatsApp not configured' };
  }

  const recipient = normalizeWhatsAppNumber(to);
  const response = await fetch(`https://graph.facebook.com/v20.0/${phoneNumberId}/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: recipient,
      type: 'text',
      text: { body }
    })
  });

  const data = await response.json();
  if (!response.ok) {
    console.error('[whatsapp] send failed:', data);
    return { ok: false, error: data?.error?.message || 'Failed to send WhatsApp message', details: data };
  }

  return { ok: true, data };
}

/*
  Sends a file (PDF/Excel report export) as a WhatsApp document message.
  The Cloud API requires a two-step flow: upload the bytes to get a media
  id, then reference that id in a "document" message.
*/
async function sendWhatsAppDocument(to, buffer, filename, mimeType, caption) {
  const accessToken = process.env.WHATSAPP_ACCESS_TOKEN;
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;

  if (!accessToken || !phoneNumberId) {
    console.error('[whatsapp] cannot send document, access token or phone number ID missing');
    return { ok: false, error: 'WhatsApp not configured' };
  }

  const recipient = normalizeWhatsAppNumber(to);

  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', mimeType);
  form.append('file', new Blob([buffer], { type: mimeType }), filename);

  const uploadResponse = await fetch(`https://graph.facebook.com/v20.0/${phoneNumberId}/media`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}` },
    body: form
  });
  const uploadData = await uploadResponse.json();
  if (!uploadResponse.ok || !uploadData.id) {
    console.error('[whatsapp] media upload failed:', uploadData);
    return { ok: false, error: uploadData?.error?.message || 'Failed to upload document', details: uploadData };
  }

  const sendResponse = await fetch(`https://graph.facebook.com/v20.0/${phoneNumberId}/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: recipient,
      type: 'document',
      document: { id: uploadData.id, filename, caption }
    })
  });

  const sendData = await sendResponse.json();
  if (!sendResponse.ok) {
    console.error('[whatsapp] send document failed:', sendData);
    return { ok: false, error: sendData?.error?.message || 'Failed to send WhatsApp document', details: sendData };
  }

  return { ok: true, data: sendData };
}

/*
  Downloads an inbound WhatsApp media file (e.g. an image/screenshot).
  Step 1: fetch the temporary download URL from Graph API using the media ID.
  Step 2: download the binary bytes with the same Bearer token.
*/
async function downloadWhatsAppMedia(mediaId) {
  const accessToken = process.env.WHATSAPP_ACCESS_TOKEN;
  if (!accessToken) {
    return { ok: false, error: 'WhatsApp access token missing' };
  }
  if (!mediaId) {
    return { ok: false, error: 'Media ID missing' };
  }

  const metaRes = await fetch(`https://graph.facebook.com/v20.0/${encodeURIComponent(mediaId)}`, {
    headers: { Authorization: `Bearer ${accessToken}` }
  });
  const metaData = await metaRes.json();
  if (!metaRes.ok || !metaData.url) {
    console.error('[whatsapp] media metadata fetch failed:', metaData);
    return { ok: false, error: metaData?.error?.message || 'Failed to fetch media URL' };
  }

  if (!String(metaData.url).startsWith('https://')) {
    return { ok: false, error: 'Invalid media download URL' };
  }

  const fileRes = await fetch(metaData.url, {
    headers: { Authorization: `Bearer ${accessToken}` }
  });
  if (!fileRes.ok) {
    console.error('[whatsapp] media download failed:', fileRes.status);
    return { ok: false, error: `Failed to download media (${fileRes.status})` };
  }

  const contentLength = Number(fileRes.headers.get('content-length') || 0);
  const MAX_MEDIA_BYTES = 10 * 1024 * 1024; // 10 MB
  if (contentLength > MAX_MEDIA_BYTES) {
    return { ok: false, error: 'Image is too large (max 10 MB)' };
  }

  const arrayBuffer = await fileRes.arrayBuffer();
  if (arrayBuffer.byteLength > MAX_MEDIA_BYTES) {
    return { ok: false, error: 'Image is too large (max 10 MB)' };
  }
  return {
    ok: true,
    buffer: Buffer.from(arrayBuffer),
    mimeType: metaData.mime_type || fileRes.headers.get('content-type') || 'image/jpeg'
  };
}

module.exports = { sendWhatsAppMessage, sendWhatsAppDocument, downloadWhatsAppMedia, normalizeWhatsAppNumber };
