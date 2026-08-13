/* ============================================================
   Canvas de Negócio IA — app logic
   BYOK (user's own key: OpenRouter, native OpenAI, or native Google Gemini).
   The tool asks the model for a strict JSON Business Model Canvas (9 blocks),
   then renders it as an editable workshop wall (color-coded sticky notes),
   supports per-block regeneration + inline edit, exports a retina PNG + text,
   and saves a localStorage library. Nothing is sent to our servers except the
   n8n membership-gate calls.
   ============================================================ */
(function () {
  'use strict';

  // ---- localStorage slots (snake_case values dodge the gitleaks KEY='literal' heuristic, COR-025) ----
  var LIB_STORE = 'canvas_ia_library';
  var LAST_STORE = 'canvas_ia_last';
  var BRIEF_STORE = 'canvas_ia_brief_store';

  // token budgets — generous per COR-034 (reasoning + content must both fit)
  var MAXTOK_FULL = 9000;
  var MAXTOK_BLOCK = 2500;

  // ---- BMC block model (canonical Osterwalder order + placement via CSS class) ----
  var BLOCKS = [
    { key: 'parcerias_chave',    cls: 'z-partners',   num: '1', pt: 'Parcerias-Chave',       en: 'Key Partners' },
    { key: 'atividades_chave',   cls: 'z-activities', num: '2', pt: 'Atividades-Chave',      en: 'Key Activities' },
    { key: 'recursos_chave',     cls: 'z-resources',  num: '3', pt: 'Recursos-Chave',        en: 'Key Resources' },
    { key: 'proposta_valor',     cls: 'z-value',      num: '4', pt: 'Proposta de Valor',     en: 'Value Propositions' },
    { key: 'relacionamento',     cls: 'z-relations',  num: '5', pt: 'Relacionamento',        en: 'Customer Relationships' },
    { key: 'canais',             cls: 'z-channels',   num: '6', pt: 'Canais',                en: 'Channels' },
    { key: 'segmentos_clientes', cls: 'z-segments',   num: '7', pt: 'Segmentos de Clientes', en: 'Customer Segments' },
    { key: 'estrutura_custos',   cls: 'z-costs',      num: '8', pt: 'Estrutura de Custos',   en: 'Cost Structure' },
    { key: 'fontes_receita',     cls: 'z-revenue',    num: '9', pt: 'Fontes de Receita',     en: 'Revenue Streams' }
  ];
  var BLOCK_BY_KEY = {}; BLOCKS.forEach(function (b) { BLOCK_BY_KEY[b.key] = b; });

  // note tint per block (mirrors styles.css sticky colors, for the PNG export)
  var NOTE_COLORS = {
    parcerias_chave: '#ffdca6', atividades_chave: '#bcdcff', recursos_chave: '#b6e8cd',
    proposta_valor: '#ffe27a', relacionamento: '#dcc9ff', canais: '#ffc2b2',
    segmentos_clientes: '#ffd0e0', estrutura_custos: '#d8dde3', fontes_receita: '#cbedac'
  };

  // ---- state ----
  var state = {
    meta: { titulo: '', resumo: '', tipo: '', publico: '', ideia: '', detalhe: 'equilibrado' },
    blocks: null,       // { key: [strings] }
    generating: false
  };
  var wired = false;

  // ============================================================ helpers
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function clean(v) { // COR-015 — normalize LLM null-like strings to ''
    if (v == null) return '';
    var s = String(v).trim();
    if (/^(null|undefined|n\/a|na|-|—|nao informado|não informado)$/i.test(s)) return '';
    return s;
  }
  function toast(msg, isErr) {
    var t = $('toast');
    if (!t) return;
    t.textContent = msg;
    t.className = 'toast show' + (isErr ? ' error' : '');
    clearTimeout(t._t);
    t._t = setTimeout(function () { t.className = 'toast' + (isErr ? ' error' : ''); }, 2800);
  }
  function activeChip(groupId) {
    var el = $(groupId) ? $(groupId).querySelector('.chip.active') : null;
    return el ? el.getAttribute('data-val') : '';
  }
  function setupChipGroup(groupId) {
    var g = $(groupId); if (!g) return;
    g.addEventListener('click', function (e) {
      var chip = e.target.closest ? e.target.closest('.chip') : null;
      if (!chip || !g.contains(chip)) return;
      g.querySelectorAll('.chip').forEach(function (c) { c.classList.remove('active'); });
      chip.classList.add('active');
    });
  }
  function slugify(s) { return String(s || 'canvas').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'canvas'; }
  function triggerDownload(url, filename) {
    var a = document.createElement('a'); a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
  }

  // ============================================================ LLM (BYOK: OpenRouter / OpenAI / Gemini)
  function fetchContent(messages, active, temperature, noReasoning, maxTokens) {
    var model = ApiKeyManager.getModel();

    // ---- native Google Gemini (AI Studio) path ----
    if (active.service === 'gemini') {
      var gModel = model.indexOf('google/') === 0 ? model.slice(7) : 'gemini-2.5-flash';
      var gUrl = 'https://generativelanguage.googleapis.com/v1beta/models/' + gModel + ':generateContent';
      var sysText = ''; var contents = [];
      messages.forEach(function (m) {
        if (m.role === 'system') { sysText += (sysText ? '\n\n' : '') + m.content; }
        else { contents.push({ role: (m.role === 'assistant' ? 'model' : 'user'), parts: [{ text: String(m.content) }] }); }
      });
      var gBody = { contents: contents, generationConfig: { temperature: temperature, maxOutputTokens: maxTokens, responseMimeType: 'application/json' } };
      if (sysText) gBody.systemInstruction = { parts: [{ text: sysText }] };
      return fetch(gUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': active.key }, body: JSON.stringify(gBody) })
        .then(function (resp) {
          return resp.text().then(function (txt) {
            if (!resp.ok) {
              var gmsg = 'Erro ' + resp.status;
              try { var gej = JSON.parse(txt); gmsg = (gej.error && (gej.error.message || gej.error)) || gmsg; } catch (e) {}
              var ger = new Error(typeof gmsg === 'string' ? gmsg : ('Erro ' + resp.status)); ger.status = resp.status; throw ger;
            }
            var gdata = {}; try { gdata = JSON.parse(txt); } catch (e) { throw new Error('Resposta ilegível do provedor.'); }
            if (gdata.promptFeedback && gdata.promptFeedback.blockReason) throw new Error('O provedor bloqueou o pedido (' + gdata.promptFeedback.blockReason + '). Ajuste o texto e tente de novo.');
            var gcand = gdata.candidates && gdata.candidates[0];
            var gparts = gcand && gcand.content && gcand.content.parts;
            var gcontent = gparts ? gparts.map(function (p) { return p.text || ''; }).join('') : '';
            if (!gcontent || !String(gcontent).trim()) { var gee = new Error('Resposta vazia do modelo'); gee.emptyContent = true; throw gee; }
            return gcontent;
          });
        });
    }

    var isDeepSeek = model.indexOf('deepseek/') === 0;
    var url, headers, body;

    if (active.service === 'openrouter') {
      url = 'https://openrouter.ai/api/v1/chat/completions';
      headers = {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + active.key,
        // ASCII only — a non-ISO-8859-1 char in a header makes fetch throw
        'HTTP-Referer': 'https://canvasia.maestrosdaia.com',
        'X-Title': 'Canvas de Negocio IA'
      };
      body = { model: model, messages: messages, temperature: temperature, max_tokens: maxTokens };
      if (!noReasoning && !isDeepSeek) body.reasoning = { effort: 'low' }; // COR-034/035
    } else {
      // native OpenAI
      url = 'https://api.openai.com/v1/chat/completions';
      headers = { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + active.key };
      var oa = model.indexOf('openai/') === 0 ? model.slice(7) : 'gpt-4o';
      body = { model: oa, messages: messages, max_completion_tokens: maxTokens };
      // omit temperature on native path — gpt-5.x reasoning models reject non-default temps
    }

    return fetch(url, { method: 'POST', headers: headers, body: JSON.stringify(body) }).then(function (resp) {
      return resp.text().then(function (txt) {
        if (!resp.ok) {
          var msg = 'Erro ' + resp.status;
          try { var ej = JSON.parse(txt); msg = (ej.error && (ej.error.message || ej.error)) || msg; } catch (e) {}
          var er = new Error(typeof msg === 'string' ? msg : ('Erro ' + resp.status)); er.status = resp.status; throw er;
        }
        var data = {}; try { data = JSON.parse(txt); } catch (e) { throw new Error('Resposta ilegível do provedor.'); }
        var content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
        if (!content || !String(content).trim()) { var ee = new Error('Resposta vazia do modelo'); ee.emptyContent = true; throw ee; }
        return content;
      });
    });
  }

  // COR-035 — retry once WITHOUT reasoning if a model answered in the reasoning channel (empty content)
  function fetchResilient(messages, temperature, maxTokens) {
    var active = ApiKeyManager.getActiveKey();
    if (!active) return Promise.reject(new Error('Nenhuma chave de API configurada.'));
    var model = ApiKeyManager.getModel();
    if (active.service === 'openai' && model.indexOf('openai/') !== 0)
      return Promise.reject(new Error('O modelo selecionado exige uma chave OpenRouter. Escolha um modelo OpenAI ou cole sua chave OpenRouter em "Chaves".'));
    if (active.service === 'gemini' && model.indexOf('google/') !== 0)
      return Promise.reject(new Error('O modelo selecionado exige uma chave OpenRouter. Escolha um modelo Google (Gemini) ou cole sua chave OpenRouter em "Chaves".'));
    return fetchContent(messages, active, temperature, false, maxTokens).catch(function (e) {
      if (e && e.emptyContent && active.service === 'openrouter') return fetchContent(messages, active, temperature, true, maxTokens);
      throw e;
    });
  }

  // repair ladder (fences → first{..last} → trailing commas → stray control chars)
  function tryParse(raw) {
    if (!raw) return null;
    var s = String(raw).trim();
    var attempts = [s];
    var fenced = s.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
    if (fenced !== s) attempts.push(fenced);
    var a = s.indexOf('{'), b = s.lastIndexOf('}');
    if (a >= 0 && b > a) attempts.push(s.slice(a, b + 1));
    var af = fenced.indexOf('{'), bf = fenced.lastIndexOf('}');
    if (af >= 0 && bf > af) attempts.push(fenced.slice(af, bf + 1));
    for (var i = 0; i < attempts.length; i++) {
      var cand = attempts[i];
      var variants = [cand, cand.replace(/,\s*([}\]])/g, '$1'), cand.replace(/[\x00-\x1f]+/g, ' ').replace(/,\s*([}\]])/g, '$1')];
      for (var j = 0; j < variants.length; j++) {
        try { var o = JSON.parse(variants[j]); if (o && typeof o === 'object') return o; } catch (e) {}
      }
    }
    return null;
  }

  function generateJSON(messages, maxTokens) {
    return fetchResilient(messages, 0.8, maxTokens).then(function (raw) {
      var obj = tryParse(raw);
      if (obj) return obj;
      // COR-032 — reroll once, stricter + lower temp
      var strict = messages.concat([{ role: 'user', content: 'Sua resposta anterior NAO era um JSON valido. Responda AGORA com APENAS o objeto JSON pedido — sem texto fora do JSON, sem markdown, sem crases. Use aspas retas.' }]);
      return fetchResilient(strict, 0.4, maxTokens).then(function (raw2) {
        var obj2 = tryParse(raw2);
        if (obj2) return obj2;
        throw new Error('O modelo não devolveu um JSON válido. Tente gerar novamente ou troque de modelo.');
      });
    });
  }

  // ============================================================ prompts
  function briefFromForm() {
    return {
      titulo: $('in-nome').value.trim(),
      ideia: $('in-ideia').value.trim(),
      publico: $('in-publico').value.trim(),
      tipo: activeChip('chips-tipo'),
      detalhe: activeChip('chips-detalhe') || 'equilibrado'
    };
  }
  function itemRange(detalhe) {
    if (detalhe === 'enxuto') return '3';
    if (detalhe === 'detalhado') return '5 a 6';
    return '4 a 5';
  }

  function systemPrompt(brief, variant) {
    var n = itemRange(brief.detalhe);
    return 'Você é um consultor sênior de estratégia e modelagem de negócios, especialista no ' +
      'Business Model Canvas (metodologia de Alexander Osterwalder) e no mercado brasileiro ' +
      '(infoprodutores, prestadores de serviço, pequenos negócios, criadores de conteúdo). ' +
      'Escreva SEMPRE em português do Brasil, de forma concreta, específica e realista — nada de ' +
      'clichê genérico ("qualidade", "bom atendimento") sem substância. ' +
      (variant ? 'Proponha um modelo de negócio ALTERNATIVO e claramente diferente para a MESMA ideia (ex.: outra forma de monetizar, outro público, outro canal principal) — não repita o modelo óbvio. ' : '') +
      'Preencha os 9 blocos do Business Model Canvas. Em cada bloco liste ' + n + ' itens CURTOS ' +
      '(cada item do tamanho de um post-it: uma frase de no máximo ~90 caracteres, sem numeração, sem ponto final obrigatório). ' +
      'Os itens devem ser coerentes entre si (a proposta de valor deve resolver a dor dos segmentos; as fontes de receita devem casar com a proposta de valor; os custos devem refletir recursos e atividades). ' +
      'Responda APENAS com um objeto JSON válido (sem markdown, sem crases, sem texto fora do JSON) nesta estrutura EXATA:\n' +
      '{\n' +
      '  "titulo": "nome curto do negócio",\n' +
      '  "resumo": "uma frase resumindo o modelo de negócio em linguagem simples",\n' +
      '  "segmentos_clientes": ["itens"],\n' +
      '  "proposta_valor": ["itens"],\n' +
      '  "canais": ["itens"],\n' +
      '  "relacionamento": ["itens"],\n' +
      '  "fontes_receita": ["itens"],\n' +
      '  "recursos_chave": ["itens"],\n' +
      '  "atividades_chave": ["itens"],\n' +
      '  "parcerias_chave": ["itens"],\n' +
      '  "estrutura_custos": ["itens"]\n' +
      '}\n' +
      'Todos os 9 arrays são obrigatórios e não podem ficar vazios. Não inclua comentários.';
  }
  function userPrompt(brief) {
    return 'NEGÓCIO / PRODUTO: ' + (brief.titulo || '(sem nome — sugira um nome curto coerente)') + '\n' +
      'O QUE VENDE / IDEIA:\n' + brief.ideia + '\n\n' +
      'PÚBLICO-ALVO: ' + (brief.publico || '(não especificado — infira da ideia)') + '\n' +
      'TIPO DE NEGÓCIO: ' + (brief.tipo || '(infira da ideia)') + '\n\n' +
      'Gere o Business Model Canvas completo em JSON, com os 9 blocos preenchidos.';
  }

  // ============================================================ normalize
  function normList(arr, cap) {
    if (!Array.isArray(arr)) {
      if (arr == null) return [];
      arr = String(arr).split(/\n|;|·|•/); // tolerate a stray string
    }
    var out = [];
    arr.forEach(function (it) {
      var s = clean(typeof it === 'string' ? it : (it && (it.texto || it.text || it.item)) || '');
      s = s.replace(/^[-•*\d.\)\s]+/, '').trim();
      if (s) out.push(s.slice(0, 160));
    });
    return out.slice(0, cap || 7);
  }
  function normalizeCanvas(obj) {
    var blocks = {};
    BLOCKS.forEach(function (b) { blocks[b.key] = normList(obj[b.key], 7); });
    return {
      titulo: clean(obj.titulo),
      resumo: clean(obj.resumo),
      blocks: blocks
    };
  }
  function anyBlockHasContent(blocks) {
    return BLOCKS.some(function (b) { return blocks[b.key] && blocks[b.key].length; });
  }

  // ============================================================ generate (full canvas)
  function generate(variant) {
    if (state.generating) return;
    var brief = briefFromForm();
    if (!brief.ideia || brief.ideia.length < 12) { toast('Descreva sua ideia / o que você vende com mais detalhe.', true); $('in-ideia').focus(); return; }
    if (!ApiKeyManager.getActiveKey()) { toast('Configure sua chave de IA primeiro.', true); MembershipGate.showScreen('key-screen'); return; }

    state.meta = { titulo: brief.titulo, resumo: '', tipo: brief.tipo, publico: brief.publico, ideia: brief.ideia, detalhe: brief.detalhe };
    try { localStorage.setItem(BRIEF_STORE, JSON.stringify(brief)); } catch (e) {}
    setLoading(true, variant ? 'Rascunhando uma variação…' : 'Rascunhando seu Canvas…');

    var msgs = [{ role: 'system', content: systemPrompt(brief, variant) }, { role: 'user', content: userPrompt(brief) }];
    var run = function () { return generateJSON(msgs, MAXTOK_FULL); };
    var p = (window.RateLimiter && RateLimiter.executeWithLimit) ? RateLimiter.executeWithLimit('generate-canvas', run) : run();

    Promise.resolve(p).then(function (obj) {
      if (obj === null) { setLoading(false); return; } // rate limited
      var norm = normalizeCanvas(obj);
      if (!anyBlockHasContent(norm.blocks)) throw new Error('O modelo não retornou os blocos. Tente novamente.');
      state.meta.titulo = norm.titulo || brief.titulo || 'Meu negócio';
      state.meta.resumo = norm.resumo;
      state.blocks = norm.blocks;
      setLoading(false);
      renderCanvas();
      persistLast();
      toast(variant ? 'Variação gerada — edite os post-its à vontade.' : 'Canvas gerado — edite os post-its à vontade.');
    }).catch(function (e) {
      setLoading(false);
      toast((e && e.message) ? e.message : 'Erro ao gerar. Tente novamente.', true);
    });
  }

  // ============================================================ per-block regenerate
  function regenBlock(key) {
    if (state.generating || !state.blocks) return;
    var b = BLOCK_BY_KEY[key]; if (!b) return;
    if (!ApiKeyManager.getActiveKey()) { toast('Configure sua chave de IA primeiro.', true); return; }
    var btn = document.querySelector('.z-regen[data-key="' + key + '"]');
    if (btn) btn.classList.add('spinning');
    state.generating = true;

    var n = itemRange(state.meta.detalhe);
    var context = BLOCKS.map(function (x) {
      var items = state.blocks[x.key] || [];
      return x.pt + ': ' + (items.length ? items.join(' | ') : '(vazio)');
    }).join('\n');

    var sys = 'Você é um consultor de Business Model Canvas (Osterwalder), escrevendo em português do Brasil. ' +
      'Regenere APENAS o bloco "' + b.pt + '" (' + b.en + ') do canvas abaixo, propondo ' + n + ' itens CURTOS e NOVOS ' +
      '(cada um até ~90 caracteres, estilo post-it, sem numeração), coerentes com os demais blocos. ' +
      'Responda APENAS com JSON: {"itens": ["...", "..."]}';
    var usr = 'NEGÓCIO: ' + (state.meta.titulo || '') + '\nIDEIA: ' + (state.meta.ideia || '') +
      '\nPÚBLICO: ' + (state.meta.publico || '(infira)') + '\n\nCANVAS ATUAL:\n' + context +
      '\n\nRegenere o bloco "' + b.pt + '".';
    var msgs = [{ role: 'system', content: sys }, { role: 'user', content: usr }];
    var run = function () { return generateJSON(msgs, MAXTOK_BLOCK); };
    var p = (window.RateLimiter && RateLimiter.executeWithLimit) ? RateLimiter.executeWithLimit('regen-block', run) : run();

    Promise.resolve(p).then(function (obj) {
      state.generating = false;
      if (btn) btn.classList.remove('spinning');
      if (obj === null) return;
      var items = normList(obj.itens || obj.items || obj[key] || obj, 7);
      if (!items.length) throw new Error('Não veio conteúdo novo. Tente de novo.');
      state.blocks[key] = items;
      renderCanvas();
      persistLast();
      toast('Bloco "' + b.pt + '" atualizado.');
    }).catch(function (e) {
      state.generating = false;
      if (btn) btn.classList.remove('spinning');
      toast((e && e.message) ? e.message : 'Erro ao regenerar.', true);
    });
  }

  // ============================================================ render
  function setLoading(on, title) {
    state.generating = on;
    $('generate-btn').disabled = on;
    $('variant-btn').disabled = on;
    $('generate-btn').querySelector('.gen-text').style.display = on ? 'none' : '';
    $('generate-btn').querySelector('.gen-loading').style.display = on ? '' : 'none';
    if (on) {
      $('empty-state').style.display = 'none';
      $('bmc').style.display = 'none';
      $('board-toolbar').style.display = 'none';
      $('model-summary').style.display = 'none';
      if (title) $('loading-title').textContent = title;
      $('loading-state').style.display = '';
    } else {
      $('loading-state').style.display = 'none';
    }
  }

  var REGEN_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 0 1 15-6.7L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-15 6.7L3 16"/><path d="M3 21v-5h5"/></svg>';

  // live index of a note among its siblings (returns -1 if detached — prevents
  // a double-remove when an empty-note blur re-renders before a pending × click)
  function noteIndex(el) {
    var c = el.parentNode; if (!c) return -1;
    var all = c.querySelectorAll(':scope > .note');
    return Array.prototype.indexOf.call(all, el);
  }
  function noteEl(key, idx, text) {
    var note = document.createElement('div');
    note.className = 'note';
    note.setAttribute('data-key', key);
    note.style.setProperty('--tilt', (((idx % 3) - 1) * 0.5) + 'deg');

    // editable TEXT lives in its own span so the × button is never captured by textContent
    var txt = document.createElement('div');
    txt.className = 'note-text';
    txt.setAttribute('contenteditable', 'true');
    txt.setAttribute('spellcheck', 'false');
    txt.setAttribute('role', 'textbox');
    txt.setAttribute('aria-label', BLOCK_BY_KEY[key].pt + ', item ' + (idx + 1));
    txt.textContent = text;
    txt.addEventListener('blur', function () {
      var i = noteIndex(note); if (i < 0) return;
      var v = clean(txt.textContent);
      var arr = state.blocks[key] || [];
      if (!v) { arr.splice(i, 1); renderCanvas(); persistLast(); return; }
      arr[i] = v; persistLast();
    });
    txt.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); txt.blur(); } });

    var x = document.createElement('button');
    x.className = 'note-x'; x.type = 'button'; x.setAttribute('aria-label', 'Remover post-it'); x.textContent = '×';
    x.addEventListener('mousedown', function (e) { e.preventDefault(); });
    x.addEventListener('click', function () {
      var i = noteIndex(note); if (i < 0) return;
      (state.blocks[key] || []).splice(i, 1);
      renderCanvas(); persistLast();
    });

    note.appendChild(txt); note.appendChild(x);
    return note;
  }

  function renderCanvas() {
    var bmc = $('bmc');
    bmc.innerHTML = '';
    BLOCKS.forEach(function (b) {
      var items = (state.blocks && state.blocks[b.key]) || [];
      var zone = document.createElement('div');
      zone.className = 'zone ' + b.cls;

      var head = document.createElement('div');
      head.className = 'zone-head';
      head.innerHTML =
        '<span class="z-num">' + b.num + '</span>' +
        '<span class="z-title">' + esc(b.pt) + '<span class="z-en">' + esc(b.en) + '</span></span>' +
        '<span class="z-actions">' +
          '<button class="z-btn z-regen" data-key="' + b.key + '" type="button" title="Regenerar este bloco" aria-label="Regenerar ' + esc(b.pt) + '">' + REGEN_ICON + '</button>' +
        '</span>';
      zone.appendChild(head);

      var notes = document.createElement('div');
      notes.className = 'notes';
      items.forEach(function (txt, i) { notes.appendChild(noteEl(b.key, i, txt)); });

      var add = document.createElement('button');
      add.className = 'add-note'; add.type = 'button';
      add.innerHTML = '<span aria-hidden="true">+</span> adicionar';
      add.addEventListener('click', function () {
        if (!state.blocks) state.blocks = {};
        if (!state.blocks[b.key]) state.blocks[b.key] = [];
        state.blocks[b.key].push('');
        renderCanvas();
        // focus the new note
        var zoneNow = bmc.querySelector('.' + b.cls);
        if (zoneNow) {
          var all = zoneNow.querySelectorAll('.note .note-text');
          var last = all[all.length - 1];
          if (last) { last.focus(); }
        }
      });
      notes.appendChild(add);
      zone.appendChild(notes);
      bmc.appendChild(zone);
    });

    // wire regen buttons
    bmc.querySelectorAll('.z-regen').forEach(function (btn) {
      btn.addEventListener('click', function () { regenBlock(btn.getAttribute('data-key')); });
    });

    bmc.style.display = '';
    $('empty-state').style.display = 'none';
    $('board-toolbar').style.display = '';
    $('bt-name').textContent = state.meta.titulo || 'Canvas';
    if (state.meta.resumo) {
      $('model-summary').style.display = '';
      $('ms-txt').innerHTML = '<strong>Modelo:</strong> ' + esc(state.meta.resumo);
    } else {
      $('model-summary').style.display = 'none';
    }
  }

  // ============================================================ persistence + library
  function persistLast() {
    try { localStorage.setItem(LAST_STORE, JSON.stringify({ meta: state.meta, blocks: state.blocks })); } catch (e) {}
  }
  function loadLast() {
    try {
      var raw = localStorage.getItem(LAST_STORE); if (!raw) return false;
      var d = JSON.parse(raw);
      if (d && d.blocks && anyBlockHasContent(d.blocks)) {
        state.meta = d.meta || state.meta; state.blocks = d.blocks;
        // restore brief inputs for continuity
        if (state.meta.titulo) $('in-nome').value = state.meta.titulo;
        if (state.meta.ideia) $('in-ideia').value = state.meta.ideia;
        if (state.meta.publico) $('in-publico').value = state.meta.publico;
        renderCanvas();
        return true;
      }
    } catch (e) {}
    return false;
  }
  function getLibrary() {
    try { return JSON.parse(localStorage.getItem(LIB_STORE) || '[]') || []; } catch (e) { return []; }
  }
  function setLibrary(arr) { try { localStorage.setItem(LIB_STORE, JSON.stringify(arr)); } catch (e) {} }
  var idCounter = 0;
  function newId() { idCounter += 1; return 'c' + Date.now() + '_' + idCounter; }

  function saveToLibrary() {
    if (!state.blocks || !anyBlockHasContent(state.blocks)) { toast('Gere um canvas antes de salvar.', true); return; }
    var lib = getLibrary();
    var name = state.meta.titulo || 'Canvas sem nome';
    var entry = { id: newId(), name: name, ts: new Date().toISOString().slice(0, 10), meta: state.meta, blocks: state.blocks };
    lib.unshift(entry);
    if (lib.length > 40) lib = lib.slice(0, 40);
    setLibrary(lib);
    toast('Canvas salvo na biblioteca (' + name + ').');
  }
  function renderLibrary() {
    var list = $('lib-list'); list.innerHTML = '';
    var lib = getLibrary();
    if (!lib.length) { list.innerHTML = '<div class="lib-empty">Nenhum canvas salvo ainda. Gere um e clique em <strong>Salvar</strong>.</div>'; return; }
    lib.forEach(function (entry) {
      var item = document.createElement('div');
      item.className = 'lib-item';
      var count = BLOCKS.reduce(function (acc, b) { return acc + ((entry.blocks && entry.blocks[b.key]) ? entry.blocks[b.key].length : 0); }, 0);
      var body = document.createElement('div');
      body.className = 'li-body';
      body.innerHTML = '<div class="li-name">' + esc(entry.name) + '</div><div class="li-meta">' + esc(entry.ts) + ' · ' + count + ' post-its</div>';
      body.addEventListener('click', function () { loadFromLibrary(entry.id); });
      var del = document.createElement('button');
      del.className = 'btn-icon li-del'; del.title = 'Excluir'; del.setAttribute('aria-label', 'Excluir canvas');
      del.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>';
      del.addEventListener('click', function (e) { e.stopPropagation(); deleteFromLibrary(entry.id); });
      item.appendChild(body); item.appendChild(del);
      list.appendChild(item);
    });
  }
  function loadFromLibrary(id) {
    var lib = getLibrary();
    var entry = lib.filter(function (e) { return e.id === id; })[0];
    if (!entry) return;
    state.meta = entry.meta || state.meta; state.blocks = entry.blocks;
    if (state.meta.titulo) $('in-nome').value = state.meta.titulo;
    if (state.meta.ideia) $('in-ideia').value = state.meta.ideia;
    if (state.meta.publico) $('in-publico').value = state.meta.publico;
    renderCanvas(); persistLast();
    $('lib-modal').style.display = 'none';
    toast('Canvas carregado: ' + (state.meta.titulo || ''));
  }
  function deleteFromLibrary(id) {
    var lib = getLibrary().filter(function (e) { return e.id !== id; });
    setLibrary(lib); renderLibrary();
  }

  // ============================================================ exports
  function exportText() {
    if (!state.blocks) return;
    var lines = [];
    lines.push('BUSINESS MODEL CANVAS — ' + (state.meta.titulo || 'Meu negócio'));
    if (state.meta.resumo) lines.push('Modelo: ' + state.meta.resumo);
    lines.push('');
    BLOCKS.forEach(function (b) {
      lines.push(b.num + '. ' + b.pt.toUpperCase() + ' (' + b.en + ')');
      var items = state.blocks[b.key] || [];
      if (!items.length) lines.push('   —');
      items.forEach(function (it) { lines.push('   • ' + it); });
      lines.push('');
    });
    lines.push('Gerado com Canvas de Negócio IA — Maestros da IA · https://canvasia.maestrosdaia.com');
    var blob = new Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    triggerDownload(url, 'canvas-' + slugify(state.meta.titulo) + '.txt');
    setTimeout(function () { URL.revokeObjectURL(url); }, 3000);
    toast('Texto baixado!');
  }

  // Self-contained CSS for the PNG export (system fonts only — PNG-export safe, COR-045)
  var EXPORT_CSS =
    '.xc{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;color:#1c1e22;background:#f5f6f4;padding:34px;box-sizing:border-box}' +
    '.xc-head{display:flex;align-items:flex-end;justify-content:space-between;margin-bottom:6px;gap:16px}' +
    '.xc-h1{font-size:30px;font-weight:800;letter-spacing:-.02em;line-height:1.1}' +
    '.xc-brand{font-size:13px;font-weight:700;color:#2f6bff;white-space:nowrap}' +
    '.xc-sub{font-size:15px;color:#464a52;margin:2px 0 18px;max-width:900px}' +
    '.xc-grid{display:grid;grid-template-columns:repeat(10,1fr);grid-template-rows:minmax(150px,auto) minmax(150px,auto) minmax(120px,auto);gap:12px;background:#fbfbf9;border:1.5px solid #d9dcd6;border-radius:14px;padding:14px}' +
    '.xz{background:#fff;border:1.7px dashed #c7cbc3;border-radius:9px;padding:12px;position:relative;min-width:0}' +
    '.xz .xtab{position:absolute;top:-1px;left:14px;width:34px;height:4px;border-radius:0 0 4px 4px}' +
    '.xz .xh{display:flex;align-items:flex-start;gap:8px;margin-bottom:9px}' +
    '.xz .xn{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:11px;font-weight:700;color:#fff;border-radius:5px;padding:2px 6px;filter:saturate(1.2) brightness(.7)}' +
    '.xz .xt{font-size:13px;font-weight:800;line-height:1.2}' +
    '.xz .xen{display:block;font-size:10px;font-weight:600;color:#7c828c;text-transform:uppercase;letter-spacing:.03em;margin-top:1px}' +
    '.xz .xnote{border-radius:7px;padding:8px 10px;font-size:12.5px;line-height:1.3;font-weight:500;margin-bottom:7px;box-shadow:0 1px 0 rgba(0,0,0,.05),0 4px 10px rgba(28,30,34,.12);word-break:break-word}' +
    '.xz.xvalue{border-style:solid;border-color:#2f6bff}';

  function buildCanvasHTML() {
    var GRID_POS = {
      parcerias_chave: 'grid-column:1/3;grid-row:1/3', atividades_chave: 'grid-column:3/5;grid-row:1/2',
      recursos_chave: 'grid-column:3/5;grid-row:2/3', proposta_valor: 'grid-column:5/7;grid-row:1/3',
      relacionamento: 'grid-column:7/9;grid-row:1/2', canais: 'grid-column:7/9;grid-row:2/3',
      segmentos_clientes: 'grid-column:9/11;grid-row:1/3', estrutura_custos: 'grid-column:1/6;grid-row:3/4',
      fontes_receita: 'grid-column:6/11;grid-row:3/4'
    };
    var zones = BLOCKS.map(function (b) {
      var color = NOTE_COLORS[b.key];
      var items = (state.blocks[b.key] || []);
      var notes = items.map(function (it) {
        return '<div class="xnote" style="background:' + color + '">' + esc(it) + '</div>';
      }).join('');
      var valueCls = b.key === 'proposta_valor' ? ' xvalue' : '';
      return '<div class="xz' + valueCls + '" style="' + GRID_POS[b.key] + '">' +
        '<span class="xtab" style="background:' + color + '"></span>' +
        '<div class="xh"><span class="xn" style="background:' + color + '">' + b.num + '</span>' +
        '<span class="xt">' + esc(b.pt) + '<span class="xen">' + esc(b.en) + '</span></span></div>' +
        notes + '</div>';
    }).join('');
    var sub = state.meta.resumo ? '<div class="xc-sub">' + esc(state.meta.resumo) + '</div>' : '<div style="height:6px"></div>';
    return '<div class="xc">' +
      '<div class="xc-head"><div class="xc-h1">' + esc(state.meta.titulo || 'Business Model Canvas') + '</div>' +
      '<div class="xc-brand">Business Model Canvas · Maestros da IA</div></div>' +
      sub +
      '<div class="xc-grid">' + zones + '</div></div>';
  }

  function exportPNG() {
    if (!state.blocks || !anyBlockHasContent(state.blocks)) { toast('Gere um canvas antes de exportar.', true); return; }
    var W = 1440;
    var inner = buildCanvasHTML();
    // offscreen measure for exact height
    var off = document.createElement('div');
    off.style.cssText = 'position:fixed;left:-99999px;top:0;width:' + W + 'px';
    off.innerHTML = '<style>' + EXPORT_CSS + '</style>' + inner;
    document.body.appendChild(off);
    var xc = off.querySelector('.xc');
    var H = xc ? xc.offsetHeight : 900;
    document.body.removeChild(off);

    var scale = 2;
    var xhtml = '<div xmlns="http://www.w3.org/1999/xhtml" style="width:' + W + 'px;height:' + H + 'px"><style>' + EXPORT_CSS + '</style>' + inner + '</div>';
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + W + ' ' + H + '" width="' + (W * scale) + '" height="' + (H * scale) + '">' +
      '<foreignObject width="' + W + '" height="' + H + '">' + xhtml + '</foreignObject></svg>';

    var img = new Image();
    var done = false;
    var timer = setTimeout(function () { if (!done) { done = true; toast('Não foi possível gerar o PNG. Use "Texto" para baixar.', true); } }, 9000);
    img.onload = function () {
      if (done) return; done = true; clearTimeout(timer);
      try {
        var canvas = document.createElement('canvas');
        canvas.width = W * scale; canvas.height = H * scale;
        var ctx = canvas.getContext('2d');
        ctx.fillStyle = '#f5f6f4'; ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0);
        canvas.toBlob(function (blob) {
          if (!blob) { toast('Falha ao exportar PNG.', true); return; }
          var url = URL.createObjectURL(blob);
          triggerDownload(url, 'canvas-' + slugify(state.meta.titulo) + '.png');
          setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
          toast('Imagem PNG baixada!');
        }, 'image/png');
      } catch (e) { toast('Falha ao exportar PNG (' + (e.message || 'erro') + ').', true); }
    };
    img.onerror = function () { if (done) return; done = true; clearTimeout(timer); toast('Não foi possível gerar o PNG. Use "Texto" para baixar.', true); };
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  }

  // ============================================================ wiring
  function clearAll() {
    state.blocks = null;
    state.meta = { titulo: '', resumo: '', tipo: '', publico: '', ideia: '', detalhe: activeChip('chips-detalhe') || 'equilibrado' };
    $('in-nome').value = ''; $('in-ideia').value = ''; $('in-publico').value = '';
    $('bmc').style.display = 'none';
    $('board-toolbar').style.display = 'none';
    $('model-summary').style.display = 'none';
    $('empty-state').style.display = '';
    try { localStorage.removeItem(LAST_STORE); } catch (e) {}
    toast('Limpo. Comece um novo canvas.');
  }

  function wire() {
    if (wired) return; wired = true;

    // model picker on the studio (COR-041/047)
    if (window.ApiKeyManager && ApiKeyManager.renderModelPicker) ApiKeyManager.renderModelPicker('model-select');

    setupChipGroup('chips-tipo');
    setupChipGroup('chips-detalhe');

    $('generate-btn').addEventListener('click', function () { generate(false); });
    $('variant-btn').addEventListener('click', function () { generate(true); });
    $('clear-btn').addEventListener('click', clearAll);
    $('save-btn').addEventListener('click', saveToLibrary);
    $('export-txt-btn').addEventListener('click', exportText);
    $('export-png-btn').addEventListener('click', exportPNG);

    // library modal
    var libModal = $('lib-modal');
    $('library-btn').addEventListener('click', function () { renderLibrary(); libModal.style.display = 'flex'; });
    $('lib-close').addEventListener('click', function () { libModal.style.display = 'none'; });
    libModal.querySelector('.modal-overlay').addEventListener('click', function () { libModal.style.display = 'none'; });

    // restore brief + last canvas
    try {
      var b = JSON.parse(localStorage.getItem(BRIEF_STORE) || 'null');
      if (b) {
        if (b.titulo) $('in-nome').value = b.titulo;
        if (b.ideia) $('in-ideia').value = b.ideia;
        if (b.publico) $('in-publico').value = b.publico;
        selectChip('chips-tipo', b.tipo); selectChip('chips-detalhe', b.detalhe);
      }
    } catch (e) {}
    loadLast();
  }
  function selectChip(groupId, val) {
    if (!val) return;
    var g = $(groupId); if (!g) return;
    var chips = g.querySelectorAll('.chip');
    chips.forEach(function (c) { if (c.getAttribute('data-val') === val) { chips.forEach(function (x) { x.classList.remove('active'); }); c.classList.add('active'); } });
  }

  // init triggers (COR-008 event + DOMContentLoaded fallback + COR-044 MutationObserver)
  window.addEventListener('maestria:app-ready', wire);
  document.addEventListener('DOMContentLoaded', function () {
    var app = document.getElementById('app-screen');
    if (app && app.classList.contains('active')) wire();
    // observe first-login gate→key→continue→app path (unified gate may not fire the event)
    if (app && window.MutationObserver) {
      var obs = new MutationObserver(function () { if (app.classList.contains('active')) wire(); });
      obs.observe(app, { attributes: true, attributeFilter: ['class'] });
    }
  });
})();
