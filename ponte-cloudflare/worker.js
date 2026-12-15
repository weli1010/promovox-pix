// promovox-picpay-ponte — Cloudflare Worker SEPARADO (não é o worker da locução).
// Só repassa pedidos do gerador de Pix (promovox-pix, no Render) para a API do PicPay, porque o firewall
// do PicPay barra o endereço do Render. Não guarda nada e só aceita os caminhos usados pelo gerador.
const DESTINO = 'https://ecommerce-api.svc.picpay.com';
const PERMITIDOS = [/^\/oauth2\/token$/, /^\/v1\/paymentlink\/create$/, /^\/v1\/paymentlink\/[A-Za-z0-9_-]{6,64}(\/transactions)?$/];

export default {
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/' || url.pathname === '/saude') return new Response('ponte ok', { status: 200 });
    if (!PERMITIDOS.some(r => r.test(url.pathname)) || !['GET', 'POST'].includes(req.method)) {
      return new Response(JSON.stringify({ erro: 'caminho não permitido' }), { status: 404, headers: { 'content-type': 'application/json' } });
    }
    const h = new Headers();
    for (const k of ['authorization', 'content-type', 'accept']) { const v = req.headers.get(k); if (v) h.set(k, v); }
    h.set('user-agent', 'PromoVox-Pix/1.0 (+https://promovox.com.br)');
    const r = await fetch(DESTINO + url.pathname + url.search, {
      method: req.method, headers: h, body: req.method === 'POST' ? await req.arrayBuffer() : undefined, redirect: 'manual'
    });
    const out = new Headers({ 'content-type': r.headers.get('content-type') || 'application/json', 'x-ponte': '1' });
    return new Response(await r.arrayBuffer(), { status: r.status, headers: out });
  }
};
