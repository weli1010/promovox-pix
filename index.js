const express = require('express');
const EfiPay = require('sdk-node-apis-efi');
const fs = require('fs');
const path = require('path');
const app = express();
app.use(express.json());

// Credenciais da Efí: ficam SOMENTE nas "Environment Variables" do Render (nunca no código / GitHub).
//   EFI_CLIENT_ID      Client ID da aplicação (produção)
//   EFI_CLIENT_SECRET  Client Secret da aplicação (produção)
//   EFI_CERT_BASE64    o certificado .p12 de produção convertido em base64
const FALTANDO = ['EFI_CLIENT_ID', 'EFI_CLIENT_SECRET', 'EFI_CERT_BASE64'].filter(k => !process.env[k]);
if (FALTANDO.length) console.error('CONFIGURAÇÃO INCOMPLETA: faltam as variáveis ' + FALTANDO.join(', ') + ' no Render.');

const certPath = path.join('/tmp', 'certificado-efi.p12');
if (process.env.EFI_CERT_BASE64) {
  fs.writeFileSync(certPath, Buffer.from(process.env.EFI_CERT_BASE64.replace(/\s+/g, ''), 'base64'));
}

const options = {
  sandbox: false,
  client_id: process.env.EFI_CLIENT_ID,
  client_secret: process.env.EFI_CLIENT_SECRET,
  certificate: certPath
};

app.post('/criar-pix', async (req, res) => {
  try {
    const { valor, chavePix } = req.body;
    // PIX_PROVEDOR=picpay no Render: cobra pela conta PicPay (Kiwi Fresh). Sem a variável, segue na Efí.
    const pp = app.locals.picpay;
    if (pp && pp.ativo()) {
      if (!pp.temCredenciais()) return res.status(500).json({ error: 'PicPay ligado mas faltam PICPAY_CLIENT_ID/PICPAY_CLIENT_SECRET' });
      return res.json(await pp.criarPix(valor));
    }
    const efipay = new EfiPay(options);
    const body = {
      calendario: { expiracao: 900 },
      valor: { original: valor },
      chave: chavePix,
      solicitacaoPagador: "Promovox - Propaganda"
    };
    const cobranca = await efipay.pixCreateImmediateCharge({}, body);
    const qrcode = await efipay.pixGenerateQRCode({ id: cobranca.loc.id });
    res.json({
      txid: cobranca.txid,
      pixCopiaECola: qrcode.qrcode,
      linkPagamento: 'https://' + cobranca.location,
      imagemQrcode: qrcode.imagemQrcode,
      status: cobranca.status
    });
  } catch (error) {
    console.error('ERRO CRIAR PIX:', error.message, JSON.stringify(error));
    res.status(500).json({ error: error.message });
  }
});

app.post('/registrar-webhook', async (req, res) => {
  try {
    const efipay = new EfiPay(options);
    const params = { chave: 'b64c383a-b3e6-4ff3-b58f-ac23c5b72390' };
    const body = { webhookUrl: 'https://propagandawatts.app.n8n.cloud/webhook/pagamento-pix?ignorar=' };
    const resultado = await efipay.pixConfigWebhook(params, body);
    res.json({ sucesso: true, resultado });
  } catch (error) {
    console.error('ERRO WEBHOOK:', error.message, JSON.stringify(error));
    res.status(500).json({ error: error.message });
  }
});

app.post('/webhook-pix', async (req, res) => {
  try {
    console.log('Webhook recebido:', JSON.stringify(req.body));
    const { pix } = req.body;
    if (pix && pix.length > 0) {
      for (const pagamento of pix) {
        console.log('PIX pago:', pagamento.txid, pagamento.valor);
      }
    }
    res.status(200).json({ ok: true });
  } catch (error) {
    res.status(200).json({ ok: true });
  }
});

app.get('/webhook-pix', (req, res) => {
  res.status(200).json({ ok: true });
});

// PicPay (Kiwi Fresh): modo opcional de cobrança + aviso de pagamento
require('./picpay')(app);

// ---------------------------------------------------------------------------------------------
// VERIFICAR: o fluxo de pagamento do n8n pergunta aqui, ANTES de entregar, se o Pix foi pago de verdade.
// (Sem isso, qualquer um que descobrisse um txid podia chamar o webhook do n8n e receber o áudio.)
//   GET /verificar?txid=XXX -> { ok:true, pago:true|false, valor, provedor }   (ok:false = não deu para conferir agora)
// Códigos do PicPay: 10 dígitos + 13 letras/números (ex.: 17974356986b22b132a0f86). O resto é Efí.
// Opcional: VERIFICAR_SECRET no Render -> exige o header X-PromoVox-Secret igual.
const ehPicPay = t => /^\d{10}[0-9a-z]{13}$/i.test(t);
app.get('/verificar', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (process.env.VERIFICAR_SECRET && req.get('X-PromoVox-Secret') !== process.env.VERIFICAR_SECRET) return res.status(403).json({ ok: false, erro: 'forbidden' });
  const txid = String(req.query.txid || '').trim();
  if (!/^[A-Za-z0-9_-]{8,60}$/.test(txid)) return res.status(400).json({ ok: false, erro: 'txid inválido' });
  try {
    if (ehPicPay(txid)) {
      const pp = app.locals.picpay;
      if (!pp || !pp.temCredenciais()) return res.status(503).json({ ok: false, erro: 'sem credenciais PicPay' });
      const pago = await pp.pagoNaApi([txid], { urgente: true });   // n8n conferindo antes de entregar: não espera o teto
      return res.json({ ok: true, pago: !!pago, valor: pago ? (Number(pago.amount || 0) / 100).toFixed(2) : '', provedor: 'picpay' });
    }
    if (FALTANDO.length) return res.status(503).json({ ok: false, erro: 'sem credenciais Efí' });
    const efipay = new EfiPay(options);
    const cob = await efipay.pixDetailCharge({ txid });
    const pago = String(cob.status || '').toUpperCase() === 'CONCLUIDA';
    const valor = (cob.pix && cob.pix[0] && cob.pix[0].valor) || (cob.valor && cob.valor.original) || '';
    console.log('verificar efi', txid, cob.status);
    return res.json({ ok: true, pago, valor: pago ? valor : '', provedor: 'efi' });
  } catch (e) {
    const msg = String((e && (e.message || e.mensagem || e.error_description)) || JSON.stringify(e)).slice(0, 200);
    // Efí responde "cobrança não encontrada" quando o txid não existe: isso é NÃO pago (não é erro de conexão)
    if (/n[aã]o encontrad|not.?found|404/i.test(msg + JSON.stringify(e || {}))) return res.json({ ok: true, pago: false, provedor: ehPicPay(txid) ? 'picpay' : 'efi' });
    console.error('verificar erro', txid, msg);
    res.status(502).json({ ok: false, erro: msg });
  }
});

app.get('/health', (req, res) => res.json({ status: FALTANDO.length ? 'faltando-configuracao' : 'ok', faltando: FALTANDO,
  provedor: (app.locals.picpay && app.locals.picpay.ativo()) ? 'picpay' : 'efi',
  picpay_credenciais: !!(app.locals.picpay && app.locals.picpay.temCredenciais()) }));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Promovox PIX rodando na porta ${PORT}`));
