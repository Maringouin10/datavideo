'use strict';

/**
 * Datavideo cameras (PTC-140, PTC-145, …) have a small JSON API behind their web page:
 *
 *   GET http://<ip>/ajaxcom?szCmd=<json>
 *
 * Observed on a PTC-140 web interface (captured browser traffic):
 *   {"QueryState":{"GetDevAttr":{}}}        -> szDevName "PTC-140", wRtspPort 554, …
 *   {"GetEnv":{"NetWork":{"nChannel":-1}}}  -> stNetPort.wPortVisca 1259, wPortRtsp 554, …
 *   {"QueryState":{"QueryStreamName":{}}}   -> stMaster "live/av0", stSlave "live/av1"
 * These read-only queries answered without a login.
 *
 * We use them to configure a found camera completely: model name, the VISCA port it really
 * listens on, and its RTSP address. Anything that fails is simply left out.
 */

async function ajax(ip, cmd, { port = 80, timeoutMs = 2500, fetchImpl = globalThis.fetch } = {}) {
  const url = `http://${ip}${port === 80 ? '' : `:${port}`}/ajaxcom?szCmd=${encodeURIComponent(JSON.stringify(cmd))}`;
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = JSON.parse(await res.text());
  if (body.nRetVal !== 0 || !body.stValue) throw new Error('camera refused the query');
  return body.stValue;
}

/**
 * @returns {Promise<null|{model:string|null, viscaPort:number|null, rtspPort:number,
 *   streams:{main:string|null, sub:string|null}, videoUrl:string|null}>}
 *   null when the device does not speak this API (not a Datavideo camera)
 */
async function queryDatavideo(ip, opts = {}) {
  const [attr, netw, names] = await Promise.allSettled([
    ajax(ip, { QueryState: { GetDevAttr: {} } }, opts),
    ajax(ip, { GetEnv: { NetWork: { nChannel: -1 } } }, opts),
    ajax(ip, { QueryState: { QueryStreamName: {} } }, opts),
  ]);
  if ([attr, netw, names].every((r) => r.status === 'rejected')) return null;
  const a = attr.value || {};
  const ports = netw.value?.stNetPort || {};
  const n = names.value || {};
  const stream = (s) => (s && s.abEnable !== 0 && s.szStreamName ? String(s.szStreamName).replace(/^\/+/, '') : null);
  const rtspPort = Number(ports.wPortRtsp || a.wRtspPort) || 554;
  const streams = { main: stream(n.stMaster), sub: stream(n.stSlave) };
  // the secondary stream is lighter (lower bit rate): ideal for a preview in the app
  const preview = streams.sub || streams.main;
  return {
    model: a.szDevName ? String(a.szDevName) : null,
    viscaPort: Number(ports.wPortVisca) || null,
    rtspPort,
    streams,
    videoUrl: preview ? `rtsp://${ip}:${rtspPort}/${preview}` : null,
  };
}

module.exports = { queryDatavideo };
