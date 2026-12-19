// core/cap-http.js — 经 polaris-lite 宿主 http-gateway（/api/http-gw/request）发起 HTTP 请求。
//
// 迁移自 Polaris 原版（Tauri invoke('router_dispatch') → cap.http → reqwest）。
// polaris-lite 无 Tauri/cap.http，改用宿主内置插件 http-gateway 的服务端转发：
//   POST /api/http-gw/request { method, url, headers, body, maxRedirects?, timeoutMs? }
//   → { status, headers, body }（body 为 UTF-8 文本；二进制场景 bodyType 由调用方按
//     content-type 判定后走 base64——gw 当前只返回文本，二进制经 gw 转发仍可，见 db.js 说明）
//
// 语义对齐原 cap.http：服务端转发天然免 CORS / 混合内容限制；http-gateway 的 request
// 默认不携带禁发头（Cookie/UA/Referer 不在白名单），如需携带需在 headers 显式传入
// （gw 会把 headers 原样转发，禁发头在服务端注入，不受浏览器剥离——这与原版一致）。
//
// 返回结构对齐原版 capHttpRequest 的约定（status/statusText/ok/contentType/headers/body/isBase64/url/timeMs），
// 调用方（api.js / db.js）无需改分支。

/** http-gateway 是否可用：面板模式恒 true（宿主有 /api/http-gw）。纯浏览器调试回退 false。 */
export function hostCapHttpAvailable() {
  // polaris-lite 外部插件运行在宿主内，/api/http-gw 恒可用；无法同步探测，按 true 处理。
  // 纯浏览器直开插件（调试）时 gw 请求会 404，由 capHttpRequest 抛错让调用方回退。
  return true
}

/**
 * 经 http-gateway 发起请求（服务端转发）。
 * @param {{method:string,url:string,headers?:object,body?:string,bodyType?:string,timeoutMs?:number}} req
 * @returns {Promise<{status:number,statusText:string,ok:boolean,contentType:string,headers:object,body:string,isBase64:boolean,url:string,timeMs:number}>}
 */
export async function capHttpRequest({ method, url, headers, body, bodyType, timeoutMs }) {
  const t0 = performance.now()
  let res
  try {
    res = await fetch('/api/http-gw/request', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        method: method || 'GET',
        url,
        headers: headers || {},
        body: body || '',
        maxRedirects: 0,
        timeoutMs: timeoutMs || 20000,
      }),
    })
  } catch (e) {
    throw new Error(`http-gateway 请求失败：${e.message}`)
  }
  if (!res.ok) {
    let msg = `HTTP ${res.status}`
    try { const j = await res.json(); if (j?.error) msg = j.error } catch {}
    throw new Error(msg)
  }
  const j = await res.json().catch(() => ({ ok: false, error: 'http-gateway 响应解析失败' }))
  if (!j.ok) throw new Error(j.error || 'http-gateway 请求失败')
  const data = j.data || j
  // gw 返回 { status, headers, body }（body 为文本）。构造与原 cap.http 对齐的返回结构。
  const hdrs = data.headers || {}
  const contentType = (hdrs['content-type'] || hdrs['Content-Type'] || '') + ''
  const bodyText = (data.body ?? '') + ''
  return {
    status: data.status ?? res.status,
    statusText: '',
    ok: (data.status ?? res.status) >= 200 && (data.status ?? res.status) < 300,
    contentType,
    headers: hdrs,
    body: bodyText,
    isBase64: false,
    url,
    timeMs: Math.round(performance.now() - t0),
  }
}
