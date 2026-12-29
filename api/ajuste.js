import crypto from 'node:crypto';
import { json, falha, alterar, ErroPedido } from './_lib.js';
import { atualizarCotas } from './mercado.js';
import { tickerOk } from './_precos.js';

// GET /api/ajuste?codigo=<código>&conta=<id>&valor=<valor na moeda da conta>&data=AAAA-MM-DD[&ref=AAAA-MM-DD]
// Deixa um acerto de saldo pendente. Na próxima vez que o app abrir, ele faz um check-in nessa data
// com esse valor para a conta e com o valor de agora para as outras. Só o hash do código fica aqui.
const HASH = '1ae548855d4e7e02bc35bfceb6c8d2c77dfe146a762216ffbd1961a6ae64e241';

export async function GET(request) {
  try {
    const u = new URL(request.url);
    const codigo = u.searchParams.get('codigo') || '';
    if (crypto.createHash('sha256').update(codigo).digest('hex') !== HASH) return json({ erro: 'não autorizado' }, 401);
    const conta = u.searchParams.get('conta') || '';
    // ?lote=<json em base64url: lista de objetos com os parâmetros> faz vários acertos de uma vez, na ordem
    if (u.searchParams.has('lote')) {
      let lista;
      try { lista = JSON.parse(Buffer.from(u.searchParams.get('lote') || '', 'base64url').toString('utf8')); } catch { throw new ErroPedido('Lote inválido.'); }
      if (!Array.isArray(lista) || !lista.length || lista.length > 30) throw new ErroPedido('Lote inválido.');
      const res = [];
      for (const p of lista) {
        if (!p || typeof p !== 'object' || 'lote' in p) throw new ErroPedido('Lote inválido.');
        const x = new URL(u.origin + u.pathname);
        x.searchParams.set('codigo', codigo);
        Object.entries(p).forEach(([k, v]) => x.searchParams.set(k, String(v)));
        const r = await GET(new Request(x));
        res.push(await r.json());
      }
      return json({ ok: res.every((r) => r && r.ok), feitos: res.length, res });
    }
    // ?conta=<id>&cnpj=<cnpj> liga a conta à cota diária do fundo na CVM e já busca as cotas
    if (u.searchParams.has('cnpj')) {
      const cnpj = (u.searchParams.get('cnpj') || '').replace(/\D/g, '');
      if (cnpj && cnpj.length !== 14) throw new ErroPedido('CNPJ inválido.');
      let achou = false;
      await alterar((e) => {
        const c = ((e.cols.config && e.cols.config.main && e.cols.config.main.contas) || []).find((x) => x.id === conta);
        if (!c) return;
        achou = true;
        if (cnpj) c.cnpj = cnpj; else delete c.cnpj;
      });
      if (!achou) throw new ErroPedido('Conta não encontrada.', 404);
      return json({ ok: true, conta, cnpj, cotas: await atualizarCotas() });
    }
    // ?exportar=1 devolve os dados (sem as inscrições de notificação), para conferir contas fora do app
    if (u.searchParams.has('exportar')) {
      const { lerEstado } = await import('./_lib.js');
      const { estado } = await lerEstado();
      const de = u.searchParams.get('desde');
      if (!de) return json({ cols: estado.cols });
      // só o que entra na conta dos investimentos, a partir de uma data (para conferir o cálculo)
      const c = estado.cols;
      const corta = (o) => Object.fromEntries(Object.entries(o || {}).filter(([k]) => k >= de));
      const cotas = Object.fromEntries(Object.entries(c.cotas || {}).map(([k, d]) => [k, Object.assign({}, d, { datas: corta(d.datas) })]));
      return json({ cols: { config: c.config, checkins: c.checkins, aportes: c.aportes, mercado: c.mercado, mercado_hist: corta(c.mercado_hist), cotas, ajustes: c.ajustes } });
    }
    // ?reserva=<valor> muda a meta da reserva de emergência
    if (u.searchParams.has('reserva')) {
      const v = Number(u.searchParams.get('reserva'));
      if (!(v > 0)) throw new ErroPedido('Valor inválido.');
      await alterar((e) => {
        const cfg = e.cols.config && e.cols.config.main;
        if (cfg) cfg.reserva = Object.assign({}, cfg.reserva, { valor: Math.round(v * 100) / 100 });
      });
      return json({ ok: true, reserva: v });
    }
    // ?nova=1&conta=<id>&nome=<nome>&lugar=<onde>&moeda=BRL|USD cria uma conta de investimento
    if (u.searchParams.has('nova')) {
      if (!/^[a-z0-9_\-]{2,40}$/.test(conta)) throw new ErroPedido('Id inválido.');
      const nome = (u.searchParams.get('nome') || '').trim().slice(0, 60);
      const lugar = (u.searchParams.get('lugar') || '').trim().slice(0, 60) || '—';
      const moeda = u.searchParams.get('moeda') === 'USD' ? 'USD' : 'BRL';
      if (!nome) throw new ErroPedido('Nome vazio.');
      let criada = false;
      await alterar((e) => {
        const cfg = e.cols.config && e.cols.config.main;
        if (!cfg) return;
        cfg.contas = cfg.contas || [];
        const c = cfg.contas.find((x) => x.id === conta);
        if (c) Object.assign(c, { nome, lugar, moeda });
        else cfg.contas.push({ id: conta, nome, lugar, tipo: 'investimento', moeda, indexador: '', taxa: null });
        criada = !c;
      });
      return json({ ok: true, conta, criada });
    }
    // Extrato do "Para mim": movReset=1 apaga os lançamentos (menos os dos gastos fixos);
    // movLote=<json em base64url> grava lançamentos do extrato; saldoMim=<valor> acerta o saldo para esse valor.
    if (u.searchParams.has('movReset')) {
      let apagados = 0;
      await alterar((e) => {
        const mv = e.cols.movimentos || {};
        Object.keys(mv).forEach((k) => { if (!(mv[k] && mv[k].fixoId)) { delete mv[k]; apagados++; } });
        e.cols.movimentos = mv;
      });
      return json({ ok: true, apagados });
    }
    if (u.searchParams.has('movLote')) {
      let lista;
      try { lista = JSON.parse(Buffer.from(u.searchParams.get('movLote') || '', 'base64url').toString('utf8')); } catch { throw new ErroPedido('Lote inválido.'); }
      if (!Array.isArray(lista) || lista.length > 60) throw new ErroPedido('Lote inválido.');
      const CATS = ['uber', 'ifood', 'restaurante', 'mercado', 'transporte', 'combustivel', 'farmacia', 'compras', 'assinaturas', 'viagem', 'lazer', 'outro'];
      const agora = new Date().toISOString();
      const docs = lista.map((m) => {
        if (!m || !/^ext-(r[0-9a-f]{18}|[0-9a-f]{24})$/.test(String(m.id)) || !['gasto', 'entrada'].includes(m.tipo) || !(Number(m.valor) > 0) || !/^\d{4}-\d{2}-\d{2}$/.test(String(m.data))) throw new ErroPedido('Lançamento inválido.');
        const d = { tipo: m.tipo, valor: Math.round(Number(m.valor) * 100) / 100, data: m.data, descricao: String(m.descricao || '').slice(0, 80), origem: 'extrato', criadoEm: agora };
        if (m.tipo === 'gasto') d.categoria = CATS.includes(m.categoria) ? m.categoria : 'outro';
        return [m.id, d];
      });
      await alterar((e) => { e.cols.movimentos = e.cols.movimentos || {}; docs.forEach(([id, d]) => { e.cols.movimentos[id] = d; }); });
      return json({ ok: true, gravados: docs.length });
    }
    // movDel=<ids separados por vírgula> apaga lançamentos; movCat=<id:categoria,...> troca a categoria
    if (u.searchParams.has('movDel') || u.searchParams.has('movCat')) {
      const del = (u.searchParams.get('movDel') || '').split(',').filter(Boolean);
      const cat = (u.searchParams.get('movCat') || '').split(',').filter(Boolean).map((x) => x.split(':'));
      let apagados = 0, trocados = 0;
      const faltou = [];
      await alterar((e) => {
        apagados = 0; trocados = 0; faltou.length = 0;
        const mv = e.cols.movimentos || {};
        del.forEach((id) => { if (Object.hasOwn(mv, id)) { delete mv[id]; apagados++; } else faltou.push(id); });
        cat.forEach(([id, c]) => { if (Object.hasOwn(mv, id) && /^[a-z]{2,20}$/.test(c || '')) { mv[id].categoria = c; trocados++; } else faltou.push(id); });
      });
      return json({ ok: !faltou.length, apagados, trocados, faltou });
    }
    // rec=<id>&valor=&paraMim=&investir=[&data=&mes=&tipo=&nova=1] corrige (ou cria) um recebimento; a aplicação ligada a ele
    // acompanha com aplicado=<valor>
    if (u.searchParams.has('rec')) {
      const id = u.searchParams.get('rec') || '';
      const num = (k) => { const v = Number(u.searchParams.get(k)); if (!u.searchParams.has(k) || !(v >= 0)) throw new ErroPedido('Valor inválido: ' + k); return Math.round(v * 100) / 100; };
      if (!/^[A-Za-z0-9_\-]{3,60}$/.test(id)) throw new ErroPedido('Id inválido.');
      const valor = num('valor'), paraMim = num('paraMim'), investir = num('investir');
      const aplicado = u.searchParams.has('aplicado') ? num('aplicado') : null;
      let res = null;
      await alterar((e) => {
        const rs = e.cols.recebimentos = e.cols.recebimentos || {};
        const agora = new Date().toISOString();
        if (!Object.hasOwn(rs, id)) {
          const data = u.searchParams.get('data') || '';
          if (!u.searchParams.has('criar') || !/^\d{4}-\d{2}-\d{2}$/.test(data)) return;
          rs[id] = { data, mes: data.slice(0, 7), tipo: 'extra', investido: false, investidoEm: null, criadoEm: agora };
        }
        Object.assign(rs[id], { valor, paraMim, investir, atualizadoEm: agora });
        const ap = Object.values(e.cols.aportes || {}).find((a) => a && a.recebId === id);
        if (aplicado != null && ap) ap.valor = aplicado;
        res = { rec: rs[id], aporte: ap || null };
      });
      if (!res) throw new ErroPedido('Recebimento não encontrado.', 404);
      return json({ ok: true, ...res });
    }
    // novock=AAAA-MM-DD cria um check-in nesse dia com os valores do último (depois é só corrigir com checkin=)
    if (u.searchParams.has('novock')) {
      const data = u.searchParams.get('novock') || '';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) throw new ErroPedido('Data inválida.');
      let itens = 0;
      await alterar((e) => {
        const cks = e.cols.checkins = e.cols.checkins || {};
        const ant = Object.keys(cks).filter((k) => k < data).sort().pop();
        const m = (e.cols.mercado && e.cols.mercado.atual) || {};
        if (!cks[data]) cks[data] = { data, itens: ant ? structuredClone(cks[ant].itens).map((i) => { delete i.cotaRef; return i; }) : [], cotacaoDolar: Number(m.dolar) || null, salvoEm: new Date().toISOString() };
        itens = cks[data].itens.length;
      });
      return json({ ok: true, data, itens });
    }
    if (u.searchParams.has('saldoMim')) {
      const alvo = Number(u.searchParams.get('saldoMim'));
      if (!Number.isFinite(alvo)) throw new ErroPedido('Valor inválido.');
      let res = null;
      await alterar((e) => {
        const c = e.cols;
        const n = (v) => Number(v) || 0;
        const doSalario = Object.values(c.recebimentos || {}).reduce((a, r) => a + n(r && r.paraMim), 0);
        let mov = 0;
        Object.values(c.movimentos || {}).forEach((m) => { if (!m) return; if (m.tipo === 'gasto') mov -= n(m.valor); else if (m.tipo === 'entrada' || m.tipo === 'ajuste') mov += n(m.valor); });
        let rev = 0;
        Object.values(c.revendas || {}).forEach((r) => { if (!r) return; rev -= n(r.compraValor) + n(r.custos); if (r.vendaData && n(r.vendaValor) > 0) rev += n(r.vendaValor) - n(r.custosVenda); });
        const inv = Object.values(c.aportes || {}).filter((a) => a && a.origem === 'mim').reduce((a, x) => a + n(x.valor), 0);
        const antes = Math.round((doSalario + mov + rev - inv) * 100) / 100;
        const delta = Math.round((alvo - antes) * 100) / 100;
        const hoje = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
        c.movimentos = c.movimentos || {};
        if (Math.abs(delta) >= 0.005) c.movimentos['aj-' + Date.now().toString(36)] = { tipo: 'ajuste', valor: delta, alvo: Math.round(alvo * 100) / 100, data: hoje, descricao: (u.searchParams.get('desc') || 'Saldo acertado pelo extrato').slice(0, 60), criadoEm: new Date().toISOString() };
        res = { antes, delta, alvo };
      });
      return json({ ok: true, ...res });
    }
    // ?investido=<id do recebimento>&conta=<aplicação>[&antes=1] marca o recebimento como investido e registra a aplicação.
    // antes=1: a aplicação já está no último check-in (entra só na conta do que foi distribuído, sem mexer nos saldos)
    if (u.searchParams.has('investido')) {
      const rid = u.searchParams.get('investido') || '';
      let res = null;
      await alterar((e) => {
        const rec = e.cols.recebimentos && e.cols.recebimentos[rid];
        const c = ((e.cols.config && e.cols.config.main && e.cols.config.main.contas) || []).find((x) => x.id === conta);
        if (!rec || !c) return;
        const agora = new Date().toISOString();
        rec.investido = true;
        rec.investidoEm = rec.investidoEm || rec.data;
        rec.atualizadoEm = agora;
        e.cols.aportes = e.cols.aportes || {};
        if (Object.values(e.cols.aportes).some((a) => a && a.recebId === rid)) { res = { ja: true }; return; }
        let criadoEm = agora;
        if (u.searchParams.has('antes')) {
          const ck = (e.cols.checkins || {})[rec.data];
          if (ck && ck.salvoEm) criadoEm = new Date(new Date(ck.salvoEm).getTime() - 1000).toISOString();
        }
        const ap = { data: rec.data, valor: Number(rec.investir) || 0, contaId: conta, moeda: c.moeda || 'BRL', criadoEm, origem: 'receb', recebId: rid };
        e.cols.aportes['rc' + rid] = ap;
        res = ap;
      });
      if (!res) throw new ErroPedido('Recebimento ou conta não encontrados.', 404);
      return json({ ok: true, aporte: res });
    }
    // ?conta=<id>&fora=1 tira a conta da rentabilidade (ex.: reserva de emergência); fora=0 volta
    if (u.searchParams.has('fora')) {
      const fora = u.searchParams.get('fora') === '1';
      let achou = false;
      await alterar((e) => {
        const c = ((e.cols.config && e.cols.config.main && e.cols.config.main.contas) || []).find((x) => x.id === conta);
        if (!c) return;
        achou = true;
        if (fora) c.foraRent = true; else delete c.foraRent;
      });
      if (!achou) throw new ErroPedido('Conta não encontrada.', 404);
      return json({ ok: true, conta, fora });
    }
    // ?conta=<id>&ticker=<código> faz a conta andar com o preço diário daquele ETF/ação e já busca os preços
    if (u.searchParams.has('ticker')) {
      const ticker = (u.searchParams.get('ticker') || '').trim().toUpperCase();
      if (ticker && !tickerOk(ticker)) throw new ErroPedido('Código inválido.');
      let achou = false;
      await alterar((e) => {
        const c = ((e.cols.config && e.cols.config.main && e.cols.config.main.contas) || []).find((x) => x.id === conta);
        if (!c) return;
        achou = true;
        if (ticker) c.ticker = ticker; else delete c.ticker;
      });
      if (!achou) throw new ErroPedido('Conta não encontrada.', 404);
      return json({ ok: true, conta, ticker, cotas: await atualizarCotas() });
    }
    // ?conta=<id>&proxy=<ETF>[&beta=1] dá ao fundo um ETF de referência para a prévia da cota (vazio tira)
    if (u.searchParams.has('proxy')) {
      const proxy = (u.searchParams.get('proxy') || '').trim().toUpperCase();
      if (proxy && !tickerOk(proxy)) throw new ErroPedido('Código inválido.');
      const beta = Number(u.searchParams.get('beta')) || 1;
      let achou = false;
      await alterar((e) => {
        const c = ((e.cols.config && e.cols.config.main && e.cols.config.main.contas) || []).find((x) => x.id === conta);
        if (!c) return;
        achou = true;
        if (proxy) { c.proxy = proxy; c.proxyBeta = beta; } else { delete c.proxy; delete c.proxyBeta; }
      });
      if (!achou) throw new ErroPedido('Conta não encontrada.', 404);
      await atualizarCotas();
      const { lerEstado } = await import('./_lib.js');
      const { estado } = await lerEstado();
      const c = ((estado.cols.config.main.contas) || []).find((x) => x.id === conta);
      const doc = c && c.cnpj && estado.cols.cotas[c.cnpj];
      return json({ ok: true, conta, proxy, beta, ultimaOficial: doc && Object.keys(doc.datas).sort().slice(-2).map((k) => [k, doc.datas[k]]), previa: doc && doc.previa });
    }
    // ?checkin=AAAA-MM-DD&conta=<id>[&valor=<valor>][&ref=AAAA-MM-DD|-] corrige um item de um check-in que já existe
    if (u.searchParams.has('checkin')) {
      const data = u.searchParams.get('checkin') || '';
      const ref = u.searchParams.get('ref');
      const valor = u.searchParams.has('valor') ? Number(u.searchParams.get('valor')) : null;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(data) || (valor != null && !(valor >= 0)) || (ref && ref !== '-' && !/^\d{4}-\d{2}-\d{2}$/.test(ref))) throw new ErroPedido('Pedido inválido.');
      // &fluxo=<valor> anota que esse valor entrou (+) ou saiu (−) da conta nesse dia sem ser rendimento
      const fluxo = u.searchParams.has('fluxo') ? Number(u.searchParams.get('fluxo')) : null;
      let item = null;
      await alterar((e) => {
        const ck = e.cols.checkins && e.cols.checkins[data];
        if (!ck) return;
        let it = (ck.itens || []).find((x) => x.id === conta);
        if (!it) {
          // conta nova nesse check-in: entra com os dados de Ajustes
          const c = ((e.cols.config && e.cols.config.main && e.cols.config.main.contas) || []).find((x) => x.id === conta);
          if (!c || valor == null) return;
          it = { id: c.id, nome: c.nome, lugar: c.lugar, tipo: c.tipo, moeda: c.moeda, valor: 0 };
          ck.itens.push(it);
        }
        if (valor != null) it.valor = Math.round(valor * 10000) / 10000;
        if (ref === '-') delete it.cotaRef; else if (ref) it.cotaRef = ref;
        if (fluxo != null && Number.isFinite(fluxo)) {
          ck.fluxos = (ck.fluxos || []).filter((f) => f.conta !== conta);
          if (fluxo) ck.fluxos.push({ conta, valor: Math.round(fluxo * 100) / 100, desc: (u.searchParams.get('desc') || '').slice(0, 60) || null });
          if (!ck.fluxos.length) delete ck.fluxos;
        }
        // os lançamentos de hoje registrados antes disso já estão nos valores
        if (u.searchParams.has('agora')) ck.salvoEm = new Date().toISOString();
        item = Object.assign({}, it);
      });
      if (!item) throw new ErroPedido('Check-in ou conta não encontrados.', 404);
      return json({ ok: true, data, item });
    }
    // ?custo=<valor>&moeda=USD|BRL&data=AAAA-MM-DD[&inst=XP][&desc=Corretagem] anota um custo (ex.: corretagem)
    // no check-in daquele dia: sai da carteira como retirada e não conta como perda de rendimento. custo=0 tira.
    if (u.searchParams.has('custo')) {
      const valor = Number(u.searchParams.get('custo'));
      const data = u.searchParams.get('data') || '';
      const moeda = u.searchParams.get('moeda') === 'USD' ? 'USD' : 'BRL';
      const inst = (u.searchParams.get('inst') || '').trim().slice(0, 30) || null;
      const desc = (u.searchParams.get('desc') || 'Corretagem').trim().slice(0, 60);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(data) || !(valor >= 0)) throw new ErroPedido('Pedido inválido.');
      let achou = false;
      await alterar((e) => {
        const ck = e.cols.checkins && e.cols.checkins[data];
        if (!ck) return;
        achou = true;
        if (valor > 0) ck.custos = [{ valor: Math.round(valor * 100) / 100, moeda, inst, desc }];
        else delete ck.custos;
      });
      if (!achou) throw new ErroPedido('Não há check-in nesse dia.', 404);
      return json({ ok: true, data, custo: valor, moeda, inst });
    }
    // ?conta=<id>&lugar=<texto> muda onde a conta fica (ex.: "XP · conta em dólar")
    if (u.searchParams.has('lugar')) {
      const lugar = (u.searchParams.get('lugar') || '').trim().slice(0, 60);
      if (!lugar) throw new ErroPedido('Lugar vazio.');
      let achou = false;
      await alterar((e) => {
        const c = ((e.cols.config && e.cols.config.main && e.cols.config.main.contas) || []).find((x) => x.id === conta);
        if (c) { c.lugar = lugar; achou = true; }
      });
      if (!achou) throw new ErroPedido('Conta não encontrada.', 404);
      return json({ ok: true, conta, lugar });
    }
    const valor = Number(u.searchParams.get('valor'));
    const data = u.searchParams.get('data') || '';
    if (!/^[A-Za-z0-9_.\-]{1,80}$/.test(conta) || !(valor >= 0) || !/^\d{4}-\d{2}-\d{2}$/.test(data)) throw new ErroPedido('Pedido inválido.');
    let existe = false;
    await alterar((e) => {
      const contas = (e.cols.config && e.cols.config.main && e.cols.config.main.contas) || [];
      existe = contas.some((c) => c.id === conta);
      if (!existe) return;
      e.cols.ajustes = e.cols.ajustes || {};
      // ref=AAAA-MM-DD: o valor informado corresponde ao preço/cota desse dia (ex.: compra feita no fechamento)
      const ref = u.searchParams.get('ref') || '';
      e.cols.ajustes[data + '-' + conta] = Object.assign({ contaId: conta, valor: Math.round(valor * 100) / 100, data, criadoEm: new Date().toISOString() }, /^\d{4}-\d{2}-\d{2}$/.test(ref) ? { cotaRef: ref } : {}, Number(u.searchParams.get('fluxo')) ? { fluxo: Number(u.searchParams.get('fluxo')), desc: (u.searchParams.get('desc') || '').slice(0, 60) || null } : {});
    });
    if (!existe) throw new ErroPedido('Conta não encontrada.', 404);
    return json({ ok: true, pendente: { conta, valor, data } });
  } catch (e) {
    return falha(e);
  }
}
