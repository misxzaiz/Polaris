/**
 * 非信任第三方轻面板与 AI 生成微应用的沙箱 iframe 双车道（W4-DP4）：
 * - 吸收 Phone SandboxedAppFrame 的真实 iframe 沙箱（sandbox="allow-scripts allow-forms"），
 *   阻断宿主 DOM/localStorage 访问；
 * - 注入轻量化 `window.polaris` postMessage RPC 桥与 `panel_state` / `panel_act` 双向控制；
 * - 仅用于非信任第三方微应用与 AI 面板，IDE 编辑器扩展仍走原生车道。
 */
import { useEffect, useMemo, useRef } from 'react'

export interface SandboxedPluginFrameProps {
  pluginId: string
  title: string
  html: string
  className?: string
  onRpc?: (method: string, params: Record<string, unknown>) => Promise<unknown>
  onRuntimeError?: (message: string) => void
}

const BRIDGE_BOOTSTRAP = `<script>(function(){
if(window.polaris)return;
var seq=0,pending=Object.create(null);
window.addEventListener('message',function(e){
  var d=e.data;if(!d||d.__polaris_res!==true)return;
  var cb=pending[d.id];if(!cb)return;delete pending[d.id];
  if(d.ok)cb.resolve(d.result);else cb.reject(new Error(d.error||'RPC failed'));
});
function call(method,params){
  return new Promise(function(resolve,reject){
    var id='rpc_'+(++seq);pending[id]={resolve:resolve,reject:reject};
    window.parent.postMessage({__polaris_rpc:true,id:id,method:method,params:params||{}},'*');
  });
}
window.addEventListener('error',function(ev){
  window.parent.postMessage({__polaris_err:true,message:String(ev.message||'runtime error')},'*');
});
window.polaris={version:'2.1',call:call,panel:{setState:function(s){return call('panel.setState',{state:s});}}};
})();</script>`

export function buildSandboxedSrcDoc(html: string): string {
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: https:; connect-src 'none'; object-src 'none'; base-uri 'none';" />`
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, (m) => `${m}${cspMeta}${BRIDGE_BOOTSTRAP}`)
  }
  return `<!doctype html><html><head><meta charset="utf-8"/>${cspMeta}${BRIDGE_BOOTSTRAP}</head><body>${html}</body></html>`
}

export function SandboxedPluginFrame({
  pluginId,
  title,
  html,
  className,
  onRpc,
  onRuntimeError,
}: SandboxedPluginFrameProps) {
  const frameRef = useRef<HTMLIFrameElement | null>(null)
  const srcDoc = useMemo(() => buildSandboxedSrcDoc(html), [html])

  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      if (!frameRef.current || ev.source !== frameRef.current.contentWindow) return
      const data = ev.data as Record<string, unknown> | null
      if (!data || typeof data !== 'object') return

      if (data.__polaris_err === true) {
        onRuntimeError?.(String(data.message ?? 'unknown error'))
        return
      }
      if (data.__polaris_rpc === true && typeof data.id === 'string' && typeof data.method === 'string') {
        const rpcId = data.id
        const method = data.method
        const params = (data.params && typeof data.params === 'object' ? data.params : {}) as Record<string, unknown>
        const target = frameRef.current.contentWindow
        if (!onRpc) {
          target?.postMessage({ __polaris_res: true, id: rpcId, ok: false, error: 'RPC not enabled' }, '*')
          return
        }
        void onRpc(method, params)
          .then((result) => target?.postMessage({ __polaris_res: true, id: rpcId, ok: true, result }, '*'))
          .catch((err) =>
            target?.postMessage(
              { __polaris_res: true, id: rpcId, ok: false, error: err instanceof Error ? err.message : String(err) },
              '*',
            ),
          )
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [onRpc, onRuntimeError])

  return (
    <iframe
      ref={frameRef}
      title={title}
      data-sandbox-plugin={pluginId}
      className={className}
      sandbox="allow-scripts allow-forms"
      referrerPolicy="no-referrer"
      srcDoc={srcDoc}
      style={{ width: '100%', height: '100%', border: 'none' }}
    />
  )
}
