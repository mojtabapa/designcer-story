// اسکریپت GitHub Actions: استوری را از یک سرور خارج از ایران به اینستاگرام می‌فرستد.
// این فایل روی GitHub Actions اجرا می‌شود (نه روی سرور ایران).
import crypto from 'node:crypto';
import fs from 'node:fs';
import { IgFlare, FileSessionStore } from 'igflare';

const SITE_URL = String(process.env.SITE_URL || 'https://designcer.ir').replace(/\/+$/, '');
const KEY = String(process.env.IG_WORKER_KEY || '').trim();

function derivedKey(key) {
  return crypto.scryptSync(String(key), 'designcer-ig-worker', 32);
}

function decryptPayload(value, key) {
  const raw = Buffer.from(String(value), 'base64');
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const enc = raw.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', derivedKey(key), iv);
  decipher.setAuthTag(tag);
  return JSON.parse(Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8'));
}

async function postWithLink(ig, jpeg, width, height, link) {
  const client = ig.client;
  const uploadId = String(Date.now());
  const uploadName = `${uploadId}_0_${Math.floor(Math.random() * 1e9)}`;
  await client.request({
    method: 'POST',
    endpoint: 'rupload_igphoto',
    rawUrl: `https://i.instagram.com/rupload_igphoto/${uploadName}`,
    rawBody: jpeg,
    withSignature: false,
    withDefaultData: false,
    headers: {
      'X-Instagram-Rupload-Params': JSON.stringify({
        retry_context: JSON.stringify({ num_step_auto_retry: 0, num_reupload: 0, num_step_manual_retry: 0 }),
        media_type: '1',
        xsharing_user_ids: '[]',
        upload_id: uploadId,
        image_compression: JSON.stringify({ lib_name: 'moz', lib_version: '3.1.m', quality: '80' })
      }),
      'X-Entity-Type': 'image/jpeg',
      'X-Entity-Name': uploadName,
      'X-Entity-Length': String(jpeg.length),
      'Content-Length': String(jpeg.length),
      'Content-Type': 'application/octet-stream',
      Offset: '0'
    }
  });
  try {
    await client.request({
      method: 'POST',
      endpoint: 'media/validate_reel_url/',
      payload: { url: link, _uid: String(client.session.auth.userId || ''), _uuid: client.session.device.uuid }
    });
  } catch (e) {
    console.warn('[worker] validate url:', e && e.message);
  }
  const nowSec = String(Math.floor(Date.now() / 1000));
  const profile = client.session.profile;
  const sticker = {
    x: 0.5, y: 0.847, z: 0, width: 0.74, height: 0.085, rotation: 0,
    type: 'story_link', is_sticker: true, selected_index: 0, tap_state: 0,
    link_type: 'web', url: link, tap_state_str_id: 'link_sticker_default'
  };
  await client.request({
    method: 'POST',
    endpoint: 'media/configure_to_story/',
    payload: {
      upload_id: uploadId,
      source_type: '3',
      configure_mode: '1',
      caption: '',
      creation_surface: 'camera',
      camera_entry_point: '12',
      capture_type: 'normal',
      client_shared_at: nowSec,
      client_timestamp: nowSec,
      story_media_creation_date: nowSec,
      disable_comments: '0',
      _uid: client.session.auth.userId !== undefined ? String(client.session.auth.userId) : '',
      device: {
        manufacturer: profile.manufacturer,
        model: profile.model,
        android_version: profile.androidVersion,
        android_release: profile.androidRelease
      },
      edits: { crop_original_size: [1080, 1920], crop_center: [0, 0], crop_zoom: 1 },
      extra: { source_width: 1080, source_height: 1920 },
      story_sticker_ids: 'link_sticker_default',
      tap_models: JSON.stringify([sticker])
    }
  });
}

async function main() {
  if (!KEY) {
    console.error('IG_WORKER_KEY is not set');
    process.exit(1);
  }
  // 1. Get a job
  const res = await fetch(`${SITE_URL}/api/ig/job`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key: KEY })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    console.error('job fetch failed:', data.error || res.status);
    process.exit(1);
  }
  if (!data.job) {
    console.log('no pending job');
    process.exit(0);
  }
  const job = data.job;
  const payload = decryptPayload(job.payload, KEY);
  console.log('processing job', payload.jobId, payload.username);

  // 2. Image bytes: the site puts the ready story JPEG into the job (base64).
  // A URL or a path under the site is also accepted.
  let imageBuffer;
  if (/^https?:\/\//i.test(payload.image) || payload.image.startsWith('/')) {
    const imgRes = await fetch(/^https?:\/\//i.test(payload.image) ? payload.image : `${SITE_URL}${payload.image}`);
    if (!imgRes.ok) throw new Error('image fetch failed: ' + imgRes.status);
    imageBuffer = Buffer.from(await imgRes.arrayBuffer());
  } else {
    imageBuffer = Buffer.from(String(payload.image || ''), 'base64');
  }
  if (!imageBuffer || imageBuffer.length < 1000) throw new Error('job image is empty');

  // 3. Login & post
  const sessionFile = `./ig-session-${payload.designerId}.json`;
  // اگر سایت نشست قبلی اینستاگرام را فرستاده، همان استفاده می‌شود
  if (payload.session && typeof payload.session === 'object') {
    try { fs.writeFileSync(sessionFile, JSON.stringify(payload.session)); } catch (e) { console.warn('seed session failed:', e && e.message); }
  }
  const store = new FileSessionStore(sessionFile);
  const ig = await IgFlare.fromStore(store, { retry: { maxRetries: 2, baseDelayMs: 500, maxDelayMs: 2000 } });
  if (ig.session.auth.userId === undefined) {
    await ig.login({ username: payload.username, password: payload.password });
    await store.save(ig.session);
  }
  let ok = false;
  let error = '';
  try {
    if (payload.link) {
      try {
        await postWithLink(ig, new Uint8Array(imageBuffer), 1080, 1920, payload.link);
        ok = true;
      } catch (e) {
        console.warn('link sticker failed, fallback:', e && e.message);
        if (String(e && e.constructor && e.constructor.name) === 'LoginRequiredError') throw e;
        await ig.upload.story(new Uint8Array(imageBuffer));
        ok = true;
      }
    } else {
      await ig.upload.story(new Uint8Array(imageBuffer));
      ok = true;
    }
  } catch (e) {
    // re-login on expiry
    if (String(e && e.constructor && e.constructor.name) === 'LoginRequiredError') {
      try {
        await ig.login({ username: payload.username, password: payload.password });
        await store.save(ig.session);
        if (payload.link) {
          try { await postWithLink(ig, new Uint8Array(imageBuffer), 1080, 1920, payload.link); ok = true; }
          catch { await ig.upload.story(new Uint8Array(imageBuffer)); ok = true; }
        } else {
          await ig.upload.story(new Uint8Array(imageBuffer)); ok = true;
        }
      } catch (e2) {
        error = String(e2 && e2.message || e2);
      }
    } else {
      error = String(e && e.message || e);
    }
  }

  // 4. Report result
  let sessionOut = null;
  try {
    if (ig.session && ig.session.auth && ig.session.auth.userId !== undefined) sessionOut = ig.session;
  } catch {}
  const reportRes = await fetch(`${SITE_URL}/api/ig/result`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key: KEY, jobId: payload.jobId, ok, error, session: sessionOut })
  });
  const reportData = await reportRes.json().catch(() => ({}));
  console.log('report:', reportData);
  if (!ok) {
    console.error('post failed:', error);
    process.exit(1);
  }
  console.log('posted successfully');
  process.exit(0);
}

main().catch((e) => {
  console.error('worker error:', e && e.stack ? e.stack : e);
  process.exit(1);
});
