// PicPay (conta Kiwi Fresh) — cobrança Pix pela "API de Link de Pagamento", mas mostrando ao cliente
// só o Pix Copia e Cola (campo brcode), igual à Efí. O cliente não vê link nem página do PicPay.
//
// Liga com a variável PIX_PROVEDOR=picpay no Render (sem ela, tudo continua na Efí).
// Variáveis (Render > Environment):
//   PICPAY_CLIENT_ID, PICPAY_CLIENT_SECRET   credenciais da integração "Link de Pagamento - API" (Painel Lojista)
//   N8N_PAGAMENTO_URL (opcional)             onde o aviso de pago é repassado (padrão: webhook pagamento-pix do n8n)
//
// Aviso de pagamento: o servidor pergunta ao PicPay a cada 15 s (PICPAY_INTERVALO_MS) se as cobranças em aberto
// foram pagas. Se um dia a "URL de notificação" for configurada no PicPay, use
//   https://promovox-pix.onrender.com/picpay/notificacao
// Em ambos os casos o pagamento é conferido na API do PicPay antes de avisar o n8n.

const UA = process.env.PICPAY_USER_AGENT || 'PromoVox-Pix/1.0 (+https://promovox.com.br)';
// produção: api.picpay.com (o endereço ecommerce-api.svc.picpay.com da documentação é barrado pelo firewall para servidores)
let BASE = (process.env.PICPAY_BASE_URL || 'https://api.picpay.com').replace(/\/+$/, '');
const N8N = process.env.N8N_PAGAMENTO_URL || 'https://propagandawatts.app.n8n.cloud/webhook/pagamento-pix';

const ativo = () => String(process.env.PIX_PROVEDOR || '').trim().toLowerCase() === 'picpay';
const temCredenciais = () => !!(process.env.PICPAY_CLIENT_ID && process.env.PICPAY_CLIENT_SECRET);

const pendentes = new Map(); // txid -> { ids, criado }
let tokenCache = { valor: '', ate: 0 };
async function token() {
  if (tokenCache.valor && Date.now() < tokenCache.ate) return tokenCache.valor;
  const r = await fetch(BASE + '/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'User-Agent': UA },
    body: JSON.stringify({ grant_type: 'client_credentials', client_id: process.env.PICPAY_CLIENT_ID, client_secret: process.env.PICPAY_CLIENT_SECRET })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error('PicPay token HTTP ' + r.status + ' ' + resumoErro(j));
  const seg = Number(j.expires_in || 300);
  tokenCache = { valor: j.access_token, ate: Date.now() + Math.max(30, seg - 30) * 1000 };
  return tokenCache.valor;
}
function resumoErro(j) {
  if (!j || typeof j !== 'object') return '';
  const partes = [j.message, j.error, j.error_description, j.businessCode];
  if (Array.isArray(j.errors)) partes.push(j.errors.map(e => (e.field ? e.field + ': ' : '') + (e.message || '')).join('; '));
  return partes.filter(Boolean).join(' | ').slice(0, 300);
}

// código do link (ex.: link.picpay.com/p/1688060808649dc38881cdc -> 1688060808649dc38881cdc)
const codigoDoLink = u => { const m = String(u || '').match(/\/p\/([A-Za-z0-9_-]+)/); return m ? m[1] : ''; };

function amanhaCuiaba() {
  // PicPay exige data DEPOIS de "hoje" no relógio dele. A data de Cuiabá quebrava depois das 23h.
  // Data UTC + 2 dias é sempre depois de hoje.
  const d = new Date(Date.now() + 2 * 24 * 3600e3);
  return d.toISOString().slice(0, 10);
}

// mesma resposta que a Efí devolve hoje: { txid, pixCopiaECola, linkPagamento, imagemQrcode, status }
async function criarPix(valor) {
  const centavos = Math.round(parseFloat(String(valor).replace(',', '.')) * 100);
  if (!(centavos >= 1)) throw new Error('valor inválido: ' + valor);
  const pedido = 'PV' + Date.now().toString(36).toUpperCase() + Math.random().toString(36).slice(2, 6).toUpperCase();
  const corpo = {
    charge: {
      name: 'PromoVox - Locucao',
      description: 'PromoVox - Propaganda',
      order_number: pedido,
      payment: { methods: ['BRCODE'], brcode_arrangements: ['PIX'] },
      amounts: { product: centavos }
    },
    options: { allow_create_pix_key: true, expired_at: amanhaCuiaba() }
  };
  if (process.env.PICPAY_REDIRECT_URL) corpo.charge.redirect_url = process.env.PICPAY_REDIRECT_URL;
  // tenta com "pode criar chave Pix" e, se o PicPay recusar (403), tenta de novo sem essa opção
  let r, j, bruto = '';
  for (const criarChave of [true, false]) {
    corpo.options.allow_create_pix_key = criarChave;
    r = await fetch(BASE + '/v1/paymentlink/create', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + await token(), 'Content-Type': 'application/json', 'Accept': 'application/json', 'User-Agent': UA },
      body: JSON.stringify(corpo)
    });
    bruto = await r.text().catch(() => '');
    try { j = JSON.parse(bruto); } catch (e) { j = {}; }
    if (r.status !== 403) break;
  }
  if (!r.ok || !j.brcode) {
    const titulo = (bruto.match(/<title>([^<]*)<\/title>/i) || [])[1];
    const ray = (bruto.match(/Ray ID:?\s*(?:<[^>]+>)*\s*([0-9a-f]{8,})/i) || [])[1];
    const quem = r.headers.get('server') || '';
    throw new Error('PicPay criar HTTP ' + r.status + (r.headers.get('x-ponte') ? ' [via ponte]' : ' [direto]') + ' base=' + BASE.replace(/^https?:\/\//, '') + ' ' + (titulo ? 'PAGINA: ' + titulo.trim() + (ray ? ' | Ray ' + ray : '') + ' | server ' + quem : (resumoErro(j) || bruto.replace(/\s+/g, ' ').slice(0, 200))));
  }
  const id = codigoDoLink(j.link) || j.paymentLinkId || j.txid || pedido;
  pendentes.set(id, { ids: [id, j.paymentLinkId, j.uuid].filter(Boolean), criado: Date.now() });
  return { txid: id, pixCopiaECola: j.brcode, linkPagamento: j.link || '', imagemQrcode: '', status: j.status || 'active' };
}

// confere na API se a cobrança tem transação paga (tenta os identificadores que o aviso trouxer)
// Proteção contra HTTP 429 (PicPay limitando pedidos): pausa geral curta e lembra qual identificador funciona.
let pausaAte = 0;
const idBom = new Map(); // txid -> id que respondeu 200
// Teto de consultas: no máximo PICPAY_MAX_CONSULTAS (padrão 10) a cada 15 s, somando o rodízio e os pedidos avulsos
// ("já paguei", rede de segurança do Worker, n8n /verificar). Assim nunca passa do limite do PicPay, mesmo em pico.
const JANELA_MS = 15000;
let janelaIni = 0, usadas = 0;
function temVaga() {
  const max = Number(process.env.PICPAY_MAX_CONSULTAS || 10);
  if (Date.now() - janelaIni >= JANELA_MS) { janelaIni = Date.now(); usadas = 0; }
  if (usadas >= max) return false;
  usadas++; return true;
}
async function pagoNaApi(ids, opc = {}) {
  // urgente = o n8n conferindo um pagamento que acabou de chegar: passa na frente do teto e da pausa
  if (!opc.urgente && Date.now() < pausaAte) throw new Error('PicPay transactions HTTP 429 (pausa)');
  if (!opc.urgente && !temVaga()) throw new Error('PicPay ocupado (teto de consultas), tenta de novo em instantes');
  const tk = await token();
  const lista = ids.filter(Boolean);
  const conhecido = idBom.get(lista[0]);
  for (const id of conhecido ? [conhecido] : lista) {
    const r = await fetch(BASE + '/v1/paymentlink/' + encodeURIComponent(id) + '/transactions', { headers: { 'Authorization': 'Bearer ' + tk, 'Accept': 'application/json', 'User-Agent': UA } });
    if (r.status === 429) { pausaAte = Date.now() + Number(process.env.PICPAY_PAUSA_429_MS || 60000); throw new Error('PicPay transactions HTTP 429'); }
    if (r.status >= 500 || r.status === 403) throw new Error('PicPay transactions HTTP ' + r.status); // fora do ar/bloqueio: não dá para afirmar "não pago"
    if (!r.ok) continue;
    if (lista[0]) { idBom.set(lista[0], id); if (idBom.size > 3000) idBom.clear(); }
    const j = await r.json().catch(() => ({}));
    const pagas = (j.transactions || []).filter(t => String(t.status).toUpperCase() === 'PAYED');
    if (pagas.length) return pagas[0];
    return null;
  }
  return null;
}

const jaRepassados = new Set(); // txids já avisados ao n8n (evita produzir duas vezes)

// O portal PicPay Empresas desta conta não tem a tela "URL de notificação"; então o próprio servidor
// pergunta ao PicPay, a cada 15 s, se as cobranças em aberto foram pagas (e o aviso por webhook, se um dia
// for configurado, também funciona — os dois passam pelo mesmo "repassar", sem duplicar).
async function repassar(txid, centavos, transId) {
  if (!txid || jaRepassados.has(txid)) return true;
  const valor = (Number(centavos || 0) / 100).toFixed(2);
  const r = await fetch(N8N, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pix: [{ txid, valor, endToEndId: 'PICPAY-' + (transId || ''), horario: new Date().toISOString(), infoPagador: 'picpay' }] })
  });
  console.log('PicPay pago -> n8n', txid, valor, 'HTTP', r.status);
  if (!r.ok) return false;
  jaRepassados.add(txid); if (jaRepassados.size > 5000) jaRepassados.clear();
  pendentes.delete(txid);
  return true;
}

const VALIDADE_MS = 26 * 3600e3;
let verificando = false;
async function verificarPendentes() {
  if (verificando || !ativo() || !temCredenciais() || !pendentes.size) return;
  verificando = true;
  try {
    // rodízio: primeiro quem está há mais tempo sem conferir; quem tocou em "já paguei" (prioridade) vai na frente
    const fila = [...pendentes].sort((a, b) => ((b[1].prioridade || 0) - (a[1].prioridade || 0)) || ((a[1].ultima || 0) - (b[1].ultima || 0)));
    for (const [txid, p] of fila) {
      const idade = Date.now() - p.criado;
      if (idade > VALIDADE_MS) { pendentes.delete(txid); continue; }
      // cobrança nova: a cada 15 s; depois de 15 min: a cada 2 min; depois de 2 h: a cada 10 min (menos pedidos ao PicPay)
      const passo = idade < 15 * 60e3 ? 0 : idade < 2 * 3600e3 ? 2 * 60e3 : 10 * 60e3;
      if (passo && Date.now() - (p.ultima || 0) < passo) continue;
      if (Date.now() < pausaAte) break;
      if (usadas >= Number(process.env.PICPAY_MAX_CONSULTAS || 10) && Date.now() - janelaIni < JANELA_MS) break;   // teto da janela: o resto fica para a próxima volta
      p.ultima = Date.now(); p.prioridade = 0;
      try {
        const pago = await pagoNaApi(p.ids);
        if (pago) await repassar(txid, pago.amount, pago.transactionId);
      } catch (e) { console.error('PicPay verificação', txid, e.message); }
    }
  } finally { verificando = false; }
}
setInterval(verificarPendentes, Number(process.env.PICPAY_INTERVALO_MS || 15000)).unref();

module.exports = function picpay(app) {
  // usado pelo /criar-pix do index.js
  app.locals.picpay = { ativo, temCredenciais, criarPix, pagoNaApi };

  // ---------------------------------------------------------------------------------------------
  // CONFERIR (rede de segurança): o Worker pergunta, a cada poucos minutos, pelos pedidos ainda
  // "aguardando_pagamento". Se o Pix foi pago e o aviso se perdeu (reinício do servidor, n8n fora
  // do ar, verificação que falhou), avisa o n8n de novo. Não depende da lista na memória.
  //   GET /picpay/conferir?txid=XXX            -> { ok, pago, repassado }
  //   GET /picpay/conferir?txid=XXX&reenviar=1 -> reenvia mesmo se já avisou antes (no máx. 1x a cada 5 min)
  const ultimoReenvio = new Map();
  app.get('/picpay/conferir', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const txid = String(req.query.txid || '').trim();
    if (!/^[A-Za-z0-9_-]{8,60}$/.test(txid)) return res.status(400).json({ ok: false, erro: 'txid inválido' });
    if (!temCredenciais()) return res.status(503).json({ ok: false, erro: 'sem credenciais PicPay' });
    if (pendentes.has(txid)) pendentes.get(txid).prioridade = Date.now();   // "já paguei"/rede de segurança: vai na frente do rodízio
    try {
      const pago = await pagoNaApi([txid]);
      if (!pago) return res.json({ ok: true, pago: false });
      let repassado = false;
      if (req.query.reenviar === '1') {
        const ult = ultimoReenvio.get(txid) || 0;
        if (Date.now() - ult > 5 * 60e3) { ultimoReenvio.set(txid, Date.now()); jaRepassados.delete(txid); repassado = await repassar(txid, pago.amount, pago.transactionId); }
        if (ultimoReenvio.size > 2000) ultimoReenvio.clear();
      } else if (!jaRepassados.has(txid)) repassado = await repassar(txid, pago.amount, pago.transactionId);
      res.json({ ok: true, pago: true, valor: (Number(pago.amount || 0) / 100).toFixed(2), repassado });
    } catch (e) { res.status(502).json({ ok: false, erro: String(e.message).slice(0, 200) }); }
  });

  // teste das credenciais: só tenta pegar o token e diz se funcionou (nunca mostra chave nenhuma)
  app.get('/picpay/teste', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!temCredenciais()) return res.json({ credenciais: false, ligado: ativo() });
    try { tokenCache = { valor: '', ate: 0 }; await token(); res.json({ credenciais: true, login_picpay: 'funcionou', ligado: ativo(), cobrancas_em_aberto: pendentes.size }); }
    catch (e) { res.json({ credenciais: true, login_picpay: 'falhou', detalhe: String(e.message).slice(0, 200), ligado: ativo() }); }
  });

  // testa endereços alternativos do PicPay (só domínios picpay.com), sem ligar para os clientes
  app.get('/picpay/teste-enderecos', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (ativo()) return res.json({ erro: 'PicPay está ligado; teste só com ele desligado' });
    const original = BASE, out = {};
    const candidatos = ['https://ecommerce-api.svc.picpay.com', 'https://api.picpay.com', 'https://api.picpay.com/ecommerce', 'https://ecommerce-api.picpay.com', 'https://api.picpay.com/paymentlink-api'];
    for (const c of candidatos) {
      BASE = c; tokenCache = { valor: '', ate: 0 };
      const r = { token: '', criar: '' };
      try { await token(); r.token = 'ok'; } catch (e) { r.token = String(e.message).replace(/\s+/g, ' ').slice(0, 90); }
      if (r.token === 'ok') {
        try { const c2 = await criarPix('1.00'); pendentes.delete(c2.txid); r.criar = 'FUNCIONOU ' + c2.txid + (/^000201/.test(c2.pixCopiaECola) ? ' (copia e cola ok)' : ''); }
        catch (e) { r.criar = String(e.message).replace(/\s+/g, ' ').slice(0, 140); }
      }
      out[c.replace('https://', '')] = r;
    }
    BASE = original; tokenCache = { valor: '', ate: 0 };
    res.json(out);
  });

  // cobrança de teste de R$ 1,00 SEM ligar o PicPay para os clientes (só diz se o PicPay aceitou; não mostra chaves)
  app.get('/picpay/teste-cobranca', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!temCredenciais()) return res.json({ credenciais: false });
    try {
      const c = await criarPix('1.00');
      pendentes.delete(c.txid); // é só teste: não fica esperando pagamento
      const g = await fetch(BASE + '/v1/paymentlink/' + encodeURIComponent(c.txid) + '/transactions', { headers: { 'Authorization': 'Bearer ' + await token(), 'Accept': 'application/json', 'User-Agent': UA } });
      const gt = await g.text();
      res.json({ cobranca_picpay: 'funcionou', copia_e_cola_ok: /^000201/.test(c.pixCopiaECola) && /br\.gov\.bcb\.pix/i.test(c.pixCopiaECola), codigo: c.txid,
        consulta_pagamento: 'HTTP ' + g.status + (/Attention Required/.test(gt) ? ' BLOQUEIO' : ' ' + gt.replace(/\s+/g, ' ').slice(0, 120)) });
    } catch (e) {
      // diagnóstico: uma consulta simples (GET) ao mesmo serviço também é barrada?
      let consulta = '';
      try {
        const g = await fetch(BASE + '/v1/paymentlink/teste-promovox/transactions', { headers: { 'Authorization': 'Bearer ' + await token(), 'Accept': 'application/json', 'User-Agent': UA } });
        const t = await g.text();
        consulta = 'GET HTTP ' + g.status + ((t.match(/<title>([^<]*)<\/title>/i) || [])[1] ? ' PAGINA ' + t.match(/<title>([^<]*)<\/title>/i)[1] : ' ' + t.replace(/\s+/g, ' ').slice(0, 120));
      } catch (e2) { consulta = 'GET erro ' + e2.message; }
      let sem_auth = '';
      try {
        const g2 = await fetch(BASE + '/v1/paymentlink/teste-promovox/transactions', { headers: { 'Accept': 'application/json', 'User-Agent': UA } });
        const t2 = await g2.text();
        sem_auth = 'GET sem autorização HTTP ' + g2.status + (/Attention Required/.test(t2) ? ' BLOQUEIO' : ' resposta-do-picpay');
      } catch (e3) { sem_auth = 'erro ' + e3.message; }
      res.json({ cobranca_picpay: 'falhou', detalhe: String(e.message).slice(0, 300), consulta, sem_auth });
    }
  });

  app.post('/picpay/notificacao', async (req, res) => {
    try {
      const b = req.body || {};
      const d = b.data || {};
      const tr = d.transaction || {};
      const ch = d.charge || {};
      if (String(b.type || '').toUpperCase() !== 'PAYMENT' || String(tr.status || '').toUpperCase() !== 'PAYED') {
        return res.status(200).json({ ok: true, ignorado: true });
      }
      const codigo = codigoDoLink(ch.checkoutLink);
      const txid = codigo || ch.paymentLinkId;
      if (txid && jaRepassados.has(txid)) return res.status(200).json({ ok: true, repetido: true });
      const confirmada = await pagoNaApi([ch.paymentLinkId, codigo]);
      if (!confirmada) {
        console.error('PicPay: aviso de pagamento NÃO confirmado na API', ch.paymentLinkId || '-', codigo || '-');
        return res.status(409).json({ ok: false, erro: 'pagamento não confirmado' }); // PicPay tenta de novo
      }
      if (!(await repassar(txid, confirmada.amount || tr.amount || ch.amount, tr.id || confirmada.transactionId))) return res.status(502).json({ ok: false });
      res.status(200).json({ ok: true });
    } catch (e) {
      console.error('PicPay notificação erro:', e.message);
      res.status(500).json({ ok: false });
    }
  });
};
