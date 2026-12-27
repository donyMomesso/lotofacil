import { createLabAudit, normalizeDraw, summarizeRecentAudits } from "./lab_integridade.mjs";

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store"
};

const RECENT_RESULTS = [
  {
    concurso: 3726,
    data: "03/07/2026",
    dezenas: [2, 5, 6, 7, 10, 13, 14, 17, 18, 19, 20, 21, 22, 24, 25]
  },
  {
    concurso: 3725,
    data: "02/07/2026",
    dezenas: [1, 2, 4, 5, 6, 8, 11, 13, 14, 16, 17, 19, 21, 24, 25]
  }
];
const LOTOFACIL_API_BASE = "https://loteriascaixa-api.herokuapp.com/api/lotofacil";
const LOTOFACIL_CAIXA_API_BASE = "https://servicebus2.caixa.gov.br/portaldeloterias/api/lotofacil";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: JSON_HEADERS
  });
}

function error(message, status = 400) {
  return json({ ok: false, message }, status);
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

function normalizeEmail(email) {
  return String(email || "").trim().toLowerCase();
}

function bytesToHex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function bufferToBase64(buffer) {
  let binary = "";
  const bytes = new Uint8Array(buffer);

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary);
}

function base64ToBuffer(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);

  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }

  return bytes.buffer;
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const derived = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" },
    key,
    256
  );

  return `pbkdf2_sha256$100000$${bytesToHex(salt)}$${bufferToBase64(derived)}`;
}

async function verifyPassword(password, storedHash) {
  const [method, iterationsRaw, saltHex, expectedBase64] = String(storedHash || "").split("$");

  if (method !== "pbkdf2_sha256" || !iterationsRaw || !saltHex || !expectedBase64) {
    return false;
  }

  const salt = new Uint8Array(saltHex.match(/.{1,2}/g).map((part) => parseInt(part, 16)));
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const derived = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: Number(iterationsRaw), hash: "SHA-256" },
    key,
    256
  );
  const expected = new Uint8Array(base64ToBuffer(expectedBase64));
  const actual = new Uint8Array(derived);

  if (expected.length !== actual.length) {
    return false;
  }

  let diff = 0;

  for (let index = 0; index < expected.length; index += 1) {
    diff |= expected[index] ^ actual[index];
  }

  return diff === 0;
}

function createToken() {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
}

function tokenExpirationDate() {
  const date = new Date();
  date.setDate(date.getDate() + 90);
  return date.toISOString();
}

function getBearerToken(request) {
  const header = request.headers.get("authorization") || "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

async function requireUser(request, env) {
  const token = getBearerToken(request);

  if (!token) {
    return null;
  }

  return env.DB.prepare(`
    SELECT usuarios.id, usuarios.nome, usuarios.email, usuarios.criado_em
    FROM sessoes
    JOIN usuarios ON usuarios.id = sessoes.usuario_id
    WHERE sessoes.token = ? AND datetime(sessoes.expira_em) > datetime('now')
  `).bind(token).first();
}

function normalizeDezenas(input) {
  const numbers = Array.isArray(input)
    ? input
    : String(input || "").match(/\d{1,2}/g) || [];
  const dezenas = numbers
    .map((value) => Number(value))
    .filter((value) => Number.isInteger(value) && value >= 1 && value <= 25);
  const unique = Array.from(new Set(dezenas)).sort((a, b) => a - b);

  if (unique.length < 15 || unique.length > 20) {
    throw new Error("Informe entre 15 e 20 dezenas validas.");
  }

  return unique;
}

function dezenasTexto(dezenas) {
  return dezenas.map((dezena) => String(dezena).padStart(2, "0")).join("-");
}

const OUTER_RING = new Set([1,2,3,4,5,6,10,11,15,16,20,21,22,23,24,25]);

function origemMetodo(metodo) {
  const raw = String(metodo || "").trim();
  if (/^Sistema\s+M[1-8]\b/i.test(raw)) {
    return raw.match(/^Sistema\s+M[1-8]/i)[0].replace(/\s+/, " ");
  }
  if (/^Painel IA Direto/i.test(raw)) return "IA Direto";
  if (/^Painel Manual/i.test(raw)) return "Manual";
  if (/^Painel/i.test(raw)) return raw.replace(/^Painel\s*/i, "") || "Painel";
  return raw || "Painel";
}

function statsDezenasTexto(texto) {
  const dezenas = normalizeDezenas(texto).slice(0, 15);
  const soma = dezenas.reduce((acc, dezena) => acc + dezena, 0);
  const pares = dezenas.filter((dezena) => dezena % 2 === 0).length;
  const moldura = dezenas.filter((dezena) => OUTER_RING.has(dezena)).length;

  return {
    soma,
    pares,
    impares: dezenas.length - pares,
    moldura,
    miolo: dezenas.length - moldura
  };
}

function media(valores) {
  return valores.length
    ? valores.reduce((acc, valor) => acc + valor, 0) / valores.length
    : 0;
}

function desvioPadraoPopulacional(valores) {
  if (!valores.length) return 0;
  const m = media(valores);
  return Math.sqrt(media(valores.map((valor) => (valor - m) ** 2)));
}

function parseApiResult(data) {
  const concurso = Number(data?.concurso || data?.numero || data?.numeroConcurso);
  const dataSorteio = String(data?.data || data?.dataApuracao || data?.dataSorteio || "").trim();
  const rawDezenas = data?.dezenas || data?.listaDezenas || data?.dezenasSorteadasOrdemSorteio || [];
  const dezenas = rawDezenas.map((value) => Number(value)).filter((value) => Number.isInteger(value));

  if (!concurso || dezenas.length !== 15) {
    return null;
  }

  return {
    concurso,
    data: dataSorteio,
    dezenas: dezenas.sort((a, b) => a - b)
  };
}

async function fetchConcurso(concurso) {
  const urls = [
    `${LOTOFACIL_CAIXA_API_BASE}/${concurso}`,
    `${LOTOFACIL_API_BASE}/${concurso}`
  ];

  for (const url of urls) {
    try {
      const response = await fetch(url, {
        headers: { accept: "application/json" }
      });

      if (!response.ok) {
        continue;
      }

      const resultado = parseApiResult(await response.json());
      if (resultado && resultado.concurso === concurso) {
        return resultado;
      }
    } catch (_err) {
      // Tenta a proxima fonte antes de declarar o concurso indisponivel.
    }
  }

  return null;
}

async function seedInitialResults(env) {
  const row = await env.DB.prepare("SELECT COUNT(*) AS total FROM resultados").first();

  if (row.total) {
    return;
  }

  for (const resultado of RECENT_RESULTS.slice().reverse()) {
    await env.DB.prepare(`
      INSERT OR IGNORE INTO resultados (concurso, data_sorteio, dezenas, dezenas_texto)
      VALUES (?, ?, ?, ?)
    `).bind(
      resultado.concurso,
      resultado.data,
      JSON.stringify(resultado.dezenas),
      dezenasTexto(resultado.dezenas)
    ).run();
  }
}

async function latestResult(env) {
  await seedInitialResults(env);
  const row = await env.DB.prepare(`
    SELECT concurso, data_sorteio, dezenas, dezenas_texto
    FROM resultados
    ORDER BY concurso DESC
    LIMIT 1
  `).first();

  if (!row) {
    return null;
  }

  return {
    concurso: row.concurso,
    data: row.data_sorteio,
    dezenas: JSON.parse(row.dezenas),
    dezenas_texto: row.dezenas_texto
  };
}

async function resultStats(env, limit = 50) {
  await seedInitialResults(env);
  const latest = await latestResult(env);
  const total = await env.DB.prepare("SELECT COUNT(*) AS total FROM resultados").first();
  const recentes = await env.DB.prepare(`
    SELECT concurso, data_sorteio, dezenas, dezenas_texto
    FROM resultados
    ORDER BY concurso DESC
    LIMIT ?
  `).bind(limit).all();

  return {
    total_concursos: total.total || 0,
    ultimo_resultado: latest,
    resultados_recentes: recentes.results.map((row) => ({
      concurso: row.concurso,
      data: row.data_sorteio,
      dezenas: JSON.parse(row.dezenas),
      dezenas_texto: row.dezenas_texto
    }))
  };
}

async function numberStats(env) {
  const rows = await env.DB.prepare(`
    SELECT concurso, dezenas
    FROM resultados
    ORDER BY concurso DESC
  `).all();
  const freq = new Map(Array.from({ length: 25 }, (_, index) => [index + 1, 0]));
  const atraso = new Map(Array.from({ length: 25 }, (_, index) => [index + 1, rows.results.length]));
  const seen = new Set();

  rows.results.forEach((row, idx) => {
    const dezenas = JSON.parse(row.dezenas);
    for (const dezena of dezenas) {
      freq.set(dezena, (freq.get(dezena) || 0) + 1);
      if (!seen.has(dezena)) {
        atraso.set(dezena, idx);
        seen.add(dezena);
      }
    }
  });

  const total = rows.results.length;
  return Array.from({ length: 25 }, (_, index) => {
    const dezena = index + 1;
    return {
      dezena,
      dezena_texto: String(dezena).padStart(2, "0"),
      frequencia: freq.get(dezena) || 0,
      frequencia_pct: total ? Number(((freq.get(dezena) || 0) * 100 / total).toFixed(2)) : 0,
      atraso: atraso.get(dezena) || 0
    };
  });
}

async function inicioStats(env) {
  const rows = await env.DB.prepare(`
    SELECT dezenas
    FROM resultados
    ORDER BY concurso ASC
  `).all();
  const total = rows.results.length;
  const counts = new Map();

  for (const row of rows.results) {
    const dezenas = JSON.parse(row.dezenas).slice().sort((a, b) => a - b);
    const inicio = dezenas[0];
    counts.set(inicio, (counts.get(inicio) || 0) + 1);
  }

  return Array.from(counts.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([inicio, quantidade]) => ({
      inicio,
      inicio_texto: String(inicio).padStart(2, "0"),
      quantidade,
      percentual: total ? Number(((quantidade * 100) / total).toFixed(4)) : 0
    }));
}

async function ensureLaboratorioTables(env) {
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS laboratorio_execucoes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      concurso INTEGER NOT NULL UNIQUE,
      quantidade INTEGER NOT NULL,
      seed INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'aguardando_resultado',
      criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      conferido_em TEXT,
      resumo_json TEXT,
      estrategias_json TEXT,
      melhor_json TEXT
    )
  `).run();
}

function parseJsonField(value, fallback) {
  try {
    return value ? JSON.parse(value) : fallback;
  } catch {
    return fallback;
  }
}

function parseLaboratorioRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    concurso: row.concurso,
    quantidade: row.quantidade,
    seed: row.seed,
    status: row.status,
    criado_em: row.criado_em,
    conferido_em: row.conferido_em,
    resumo: parseJsonField(row.resumo_json, null),
    estrategias: parseJsonField(row.estrategias_json, []),
    melhor: parseJsonField(row.melhor_json, null)
  };
}

async function latestLaboratorio(env) {
  await ensureLaboratorioTables(env);
  const row = await env.DB.prepare(`
    SELECT *
    FROM laboratorio_execucoes
    ORDER BY concurso DESC, id DESC
    LIMIT 1
  `).first();
  return parseLaboratorioRow(row);
}

async function latestLaboratorioConferido(env) {
  await ensureLaboratorioTables(env);
  const row = await env.DB.prepare(`
    SELECT *
    FROM laboratorio_execucoes
    WHERE status = 'conferido'
    ORDER BY concurso DESC, id DESC
    LIMIT 1
  `).first();
  return parseLaboratorioRow(row);
}

async function laboratoriosConferidosRecentes(env, limit = 10) {
  await ensureLaboratorioTables(env);
  const rows = await env.DB.prepare(`
    SELECT *
    FROM laboratorio_execucoes
    WHERE status = 'conferido'
    ORDER BY concurso DESC
    LIMIT ?
  `).bind(limit).all();
  return rows.results.map(parseLaboratorioRow).filter(Boolean);
}

function aggregateLaboratorios(labs) {
  const valid = (labs || []).filter((lab) => lab?.resumo);
  if (!valid.length) return null;

  const resumo = {
    quantidade: 0,
    acertos_11: 0,
    acertos_12: 0,
    acertos_13: 0,
    acertos_14: 0,
    acertos_15: 0,
    acertos_11_mais: 0,
    melhor_acerto: 0,
    media_acertos: 0
  };
  const estrategiasMap = new Map();
  let melhor = null;

  for (const lab of valid) {
    const r = lab.resumo || {};
    const qtd = Number(r.quantidade || lab.quantidade || 0);
    resumo.quantidade += qtd;
    resumo.acertos_11 += Number(r.acertos_11 || 0);
    resumo.acertos_12 += Number(r.acertos_12 || 0);
    resumo.acertos_13 += Number(r.acertos_13 || 0);
    resumo.acertos_14 += Number(r.acertos_14 || 0);
    resumo.acertos_15 += Number(r.acertos_15 || 0);
    resumo.acertos_11_mais += Number(r.acertos_11_mais || 0);
    resumo.media_acertos += Number(r.media_acertos || 0) * qtd;
    resumo.melhor_acerto = Math.max(resumo.melhor_acerto, Number(r.melhor_acerto || 0));

    if (!melhor || Number(lab.melhor?.acertos || 0) > Number(melhor.acertos || 0)) {
      melhor = lab.melhor;
    }

    for (const item of lab.estrategias || []) {
      const current = estrategiasMap.get(item.key) || {
        key: item.key,
        label: item.label,
        jogos: 0,
        soma_acertos: 0,
        acertos_11: 0,
        acertos_12: 0,
        acertos_13: 0,
        acertos_14: 0,
        acertos_15: 0,
        melhor_acerto: 0,
        melhor_dezenas: []
      };
      current.jogos += Number(item.jogos || 0);
      current.soma_acertos += Number(item.soma_acertos || 0);
      current.acertos_11 += Number(item.acertos_11 || 0);
      current.acertos_12 += Number(item.acertos_12 || 0);
      current.acertos_13 += Number(item.acertos_13 || 0);
      current.acertos_14 += Number(item.acertos_14 || 0);
      current.acertos_15 += Number(item.acertos_15 || 0);
      if (Number(item.melhor_acerto || 0) > current.melhor_acerto) {
        current.melhor_acerto = Number(item.melhor_acerto || 0);
        current.melhor_dezenas = item.melhor_dezenas || [];
      }
      estrategiasMap.set(item.key, current);
    }
  }

  if (resumo.quantidade) {
    resumo.media_acertos = Number((resumo.media_acertos / resumo.quantidade).toFixed(4));
  }

  const estrategias = Array.from(estrategiasMap.values()).map((item) => ({
    ...item,
    media_acertos: item.jogos ? Number((item.soma_acertos / item.jogos).toFixed(4)) : 0,
    taxa_11_mais: item.jogos ? Number((((item.acertos_11 + item.acertos_12 + item.acertos_13 + item.acertos_14 + item.acertos_15) * 100) / item.jogos).toFixed(2)) : 0,
    score: item.soma_acertos + item.acertos_11 * 25 + item.acertos_12 * 80 + item.acertos_13 * 450 + item.acertos_14 * 2500 + item.acertos_15 * 15000
  })).sort((a, b) => b.score - a.score || b.media_acertos - a.media_acertos);

  return {
    concursos: valid.map((lab) => lab.concurso),
    quantidade: resumo.quantidade,
    resumo,
    estrategias,
    melhor
  };
}

// data_sorteio e gravado como "DD/MM/AAAA" (ver parseApiResult/RECENT_RESULTS).
function parseDataSorteioToDate(dataStr) {
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(dataStr || "").trim());
  if (!match) return null;
  const [, dd, mm, yyyy] = match;
  return new Date(Date.UTC(Number(yyyy), Number(mm) - 1, Number(dd)));
}

function formatDateBR(date) {
  const dd = String(date.getUTCDate()).padStart(2, "0");
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const yyyy = date.getUTCFullYear();
  return `${dd}/${mm}/${yyyy}`;
}

// Brasilia = UTC-3 o ano todo desde 2019 (sem horario de verao). Aproximacao suficiente
// para decidir "que dia da semana e hoje" sem depender de biblioteca de timezone.
function nowBrasilia() {
  return new Date(Date.now() - 3 * 60 * 60 * 1000);
}

// Semana da Lotofacil roda de segunda a sabado (sem sorteio no domingo). Devolve a
// segunda-feira e o sabado da semana que contem `date`, mais uma chave estavel para agrupar.
function weekBoundsForDate(date) {
  const dayOfWeek = date.getUTCDay(); // 0=domingo ... 6=sabado
  const diffToMonday = (dayOfWeek + 6) % 7; // segunda=0 ... domingo=6
  const monday = new Date(date.getTime() - diffToMonday * 86400000);
  const saturday = new Date(monday.getTime() + 5 * 86400000);
  return {
    key: monday.toISOString().slice(0, 10),
    inicio: formatDateBR(monday),
    fim: formatDateBR(saturday)
  };
}

function weekBoundsForDataSorteio(dataStr) {
  const date = parseDataSorteioToDate(dataStr);
  return date ? weekBoundsForDate(date) : null;
}

function semanaJanela(referenceDate = nowBrasilia()) {
  const bounds = weekBoundsForDate(referenceDate);
  const dias = ["Domingo", "Segunda", "Terca", "Quarta", "Quinta", "Sexta", "Sabado"];
  const diaSemana = referenceDate.getUTCDay();
  return {
    semana_inicio: bounds.inicio,
    semana_fim: bounds.fim,
    hoje: formatDateBR(referenceDate),
    dia_semana: dias[diaSemana],
    encerrada: diaSemana === 0
  };
}

async function laboratoriosConferidosComData(env, limit = 80) {
  await ensureLaboratorioTables(env);
  const rows = await env.DB.prepare(`
    SELECT laboratorio_execucoes.*, resultados.data_sorteio AS data_sorteio
    FROM laboratorio_execucoes
    LEFT JOIN resultados ON resultados.concurso = laboratorio_execucoes.concurso
    WHERE laboratorio_execucoes.status = 'conferido'
    ORDER BY laboratorio_execucoes.concurso DESC
    LIMIT ?
  `).bind(limit).all();
  return rows.results
    .map((row) => {
      const lab = parseLaboratorioRow(row);
      return lab ? { ...lab, data_sorteio: row.data_sorteio } : null;
    })
    .filter(Boolean);
}

function agruparLaboratoriosPorSemana(labsComData) {
  const grupos = new Map();
  for (const lab of labsComData) {
    const bounds = weekBoundsForDataSorteio(lab.data_sorteio);
    if (!bounds) continue;
    const grupo = grupos.get(bounds.key) || { key: bounds.key, inicio: bounds.inicio, fim: bounds.fim, labs: [] };
    grupo.labs.push(lab);
    grupos.set(bounds.key, grupo);
  }
  return Array.from(grupos.values()).sort((a, b) => b.key.localeCompare(a.key));
}

// Agrega o laboratorio de 20 mil jogos por semana (segunda-sabado), reaproveitando os
// resumos ja calculados por concurso (aggregateLaboratorios) - nao reprocessa os jogos brutos.
async function laboratorioSemanal(env, referenceDate = nowBrasilia()) {
  const labsComData = await laboratoriosConferidosComData(env, 80);
  const semanas = agruparLaboratoriosPorSemana(labsComData);
  const boundsHoje = weekBoundsForDate(referenceDate);
  const grupoAtual = semanas.find((g) => g.key === boundsHoje.key)
    || { key: boundsHoje.key, inicio: boundsHoje.inicio, fim: boundsHoje.fim, labs: [] };

  const concursos = grupoAtual.labs
    .slice()
    .sort((a, b) => a.concurso - b.concurso)
    .map((lab) => ({
      concurso: lab.concurso,
      data: lab.data_sorteio,
      final_0_5: Number(lab.concurso || 0) % 5 === 0,
      melhor_acerto: lab.resumo?.melhor_acerto || 0,
      media_acertos: lab.resumo?.media_acertos || 0,
      quantidade: lab.resumo?.quantidade || lab.quantidade || 0
    }));

  const atual = {
    semana_inicio: grupoAtual.inicio,
    semana_fim: grupoAtual.fim,
    concursos,
    agregado: aggregateLaboratorios(grupoAtual.labs)
  };

  const historico = semanas.slice(0, 8).map((grupo) => {
    const agregado = aggregateLaboratorios(grupo.labs);
    const qtd = agregado?.resumo?.quantidade || 0;
    return {
      semana_inicio: grupo.inicio,
      semana_fim: grupo.fim,
      quantidade_concursos: grupo.labs.length,
      quantidade_jogos: qtd,
      media_acertos: agregado?.resumo?.media_acertos || 0,
      melhor_acerto: agregado?.resumo?.melhor_acerto || 0,
      taxa_11_mais: qtd ? Number((((agregado.resumo.acertos_11_mais || 0) * 100) / qtd).toFixed(3)) : 0
    };
  });

  return { atual, historico };
}

async function latestCycle(env) {
  const row = await env.DB.prepare(`
    SELECT id, iniciado_em, finalizado_em, status, novos_concursos, conferencias,
           jogos_descartados, sessoes_expiradas, proximo_concurso, jogos_gerados, erro
    FROM execucoes_ciclo
    ORDER BY datetime(iniciado_em) DESC
    LIMIT 1
  `).first();

  if (!row) {
    return null;
  }

  return {
    ...row,
    novos_concursos: JSON.parse(row.novos_concursos || "[]")
  };
}

async function insertResult(env, resultado) {
  const inserted = await env.DB.prepare(`
    INSERT OR IGNORE INTO resultados (concurso, data_sorteio, dezenas, dezenas_texto)
    VALUES (?, ?, ?, ?)
  `).bind(
    resultado.concurso,
    resultado.data,
    JSON.stringify(resultado.dezenas),
    dezenasTexto(resultado.dezenas)
  ).run();

  return Boolean(inserted.meta.changes);
}

function scoreSet(dezenas) {
  const soma = dezenas.reduce((total, dezena) => total + dezena, 0);
  const pares = dezenas.filter((dezena) => dezena % 2 === 0).length;

  return { soma, pares, impares: dezenas.length - pares };
}

function seededRandom(seed) {
  let state = seed % 2147483647;
  if (state <= 0) state += 2147483646;
  return () => {
    state = state * 16807 % 2147483647;
    return (state - 1) / 2147483646;
  };
}

function sampleNumbers(randomFn, size = 15) {
  const numbers = Array.from({ length: 25 }, (_, index) => index + 1);
  for (let i = numbers.length - 1; i > 0; i -= 1) {
    const j = Math.floor(randomFn() * (i + 1));
    [numbers[i], numbers[j]] = [numbers[j], numbers[i]];
  }
  return numbers.slice(0, size).sort((a, b) => a - b);
}

const PRIMEIRA_DEZENA_MAX = 4;
const INICIOS_FORTES = [1, 2];
const INICIOS_RAROS = [3, 4];
const SOMA_PRINCIPAL_MIN = 175;
const SOMA_PRINCIPAL_MAX = 195;
const SOMA_SECUNDARIA_MAX = 205;

function inicioProvavel(dezenas) {
  return dezenas.length > 0 && Math.min(...dezenas) <= PRIMEIRA_DEZENA_MAX;
}

function inicioForte(dezenas) {
  return dezenas.length > 0 && Math.min(...dezenas) <= 2;
}

function escolherInicioPreferencial(salt = 0, permitirRaro = false) {
  if (permitirRaro && salt % 20 === 0) return 4;
  if (permitirRaro && salt % 10 === 0) return 3;
  return salt % 4 === 0 ? 2 : 1;
}

function aplicarRegraInicio(dezenas, salt = 0, permitirRaro = false) {
  const sorted = Array.from(new Set(dezenas)).sort((a, b) => a - b).slice(0, 15);
  if (inicioForte(sorted) || (permitirRaro && inicioProvavel(sorted))) {
    return sorted;
  }

  const escolhida = escolherInicioPreferencial(salt, permitirRaro);
  if (sorted.includes(escolhida)) {
    return sorted;
  }
  return [...sorted.slice(0, 14), escolhida].sort((a, b) => a - b);
}

function sampleNumbersComInicio(randomFn, size = 15) {
  for (let tentativa = 0; tentativa < 100; tentativa += 1) {
    const dezenas = sampleNumbers(randomFn, size);
    if (inicioForte(dezenas)) {
      return dezenas;
    }
  }

  return aplicarRegraInicio(sampleNumbers(randomFn, size));
}

function pairKey(a, b) {
  return `${Math.min(a, b)}-${Math.max(a, b)}`;
}

function recentPairs(results, limit = 30) {
  const pairs = new Set();
  for (const result of results.slice(0, limit)) {
    const dezenas = result.dezenas.slice().sort((a, b) => a - b);
    for (let i = 0; i < dezenas.length; i += 1) {
      for (let j = i + 1; j < dezenas.length; j += 1) {
        pairs.add(pairKey(dezenas[i], dezenas[j]));
      }
    }
  }
  return pairs;
}

function repeatedCount(dezenas, previousResult) {
  const previous = new Set(previousResult || []);
  return dezenas.filter((dezena) => previous.has(dezena)).length;
}

function adjacentPairCoverage(dezenas, pairs) {
  let total = 0;
  for (let i = 1; i < dezenas.length; i += 1) {
    if (pairs.has(pairKey(dezenas[i - 1], dezenas[i]))) {
      total += 1;
    }
  }
  return total;
}

function somaAlvoRecente(results) {
  const somas = results
    .slice(0, 3)
    .map((result) => result.dezenas.reduce((acc, dezena) => acc + dezena, 0))
    .filter((soma) => soma > 0);
  if (!somas.length) return 190;
  const pesoTotal = somas.reduce((acc, _soma, idx) => acc + (somas.length - idx), 0);
  const mediaPonderada = somas.reduce((acc, soma, idx) => acc + soma * (somas.length - idx), 0) / pesoTotal;
  return Math.max(SOMA_PRINCIPAL_MIN, Math.min(SOMA_PRINCIPAL_MAX, Math.round(mediaPonderada)));
}

function advancedScore(dezenas, pairs, previousResult, somaAlvo = 190) {
  const { soma, pares } = scoreSet(dezenas);
  const repeticoes = repeatedCount(dezenas, previousResult);
  const cobertura = adjacentPairCoverage(dezenas, pairs);
  let score = 0;

  if (soma >= SOMA_PRINCIPAL_MIN && soma <= SOMA_PRINCIPAL_MAX) {
    score += 18;
    score += 14 * Math.max(0, 1 - Math.abs(soma - somaAlvo) / 25);
  } else if (soma >= SOMA_PRINCIPAL_MAX + 1 && soma <= SOMA_SECUNDARIA_MAX) {
    score += 5;
  }
  if (inicioForte(dezenas)) score += 16;
  else if (inicioProvavel(dezenas)) score += 3;
  if (pares >= 7 && pares <= 9) score += 8;
  if (repeticoes >= 8 && repeticoes <= 11) {
    score += 20;
    score += (repeticoes - 7) * 2;
  }
  if (cobertura >= 8) score += 15 + (cobertura - 8) * 2;
  if (soma < 170 || soma > 230) score -= 20;
  if (pares < 6 || pares > 10) score -= 10;

  return Math.max(0, score);
}

function bestAdvancedGame(results, concurso, salt, filterFn = null, somaAlvo = somaAlvoRecente(results)) {
  const previousResult = results[0]?.dezenas || [];
  const pairs = recentPairs(results);
  const randomFn = seededRandom(concurso * 1009 + salt * 7919);
  let best = null;
  let bestScore = -1;

  for (let i = 0; i < 1500; i += 1) {
    const candidate = sampleNumbers(randomFn);
    if (!inicioForte(candidate)) {
      continue;
    }
    const repeticoes = repeatedCount(candidate, previousResult);
    const stats = scoreSet(candidate);

    if (filterFn && !filterFn(candidate, stats, repeticoes)) {
      continue;
    }

    const score = advancedScore(candidate, pairs, previousResult, somaAlvo);
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
    }
  }

  return best || sampleNumbersComInicio(randomFn);
}

function enforceRecommendationRules(dezenas, slot = 0) {
  const salt = (slot + 1) * 37;
  let best = aplicarRegraInicio(dezenas, salt, false);
  let bestPenalty = Number.POSITIVE_INFINITY;
  const all = Array.from({ length: 25 }, (_, index) => index + 1);
  const alvoDiverso = [176, 179, 182, 186, 190, 194, 178, 192, 184][slot % 9];

  const penalty = (candidate) => {
    const stats = scoreSet(candidate);
    let total = 0;
    if (!inicioForte(candidate)) total += 10000;
    if (stats.soma < SOMA_PRINCIPAL_MIN) total += (SOMA_PRINCIPAL_MIN - stats.soma) * 100;
    if (stats.soma > SOMA_PRINCIPAL_MAX) total += (stats.soma - SOMA_PRINCIPAL_MAX) * 100;
    if (stats.pares < 6) total += (6 - stats.pares) * 30;
    if (stats.pares > 9) total += (stats.pares - 9) * 30;
    return total + Math.abs(stats.soma - alvoDiverso) * 40;
  };

  bestPenalty = penalty(best);
  for (let round = 0; round < 14 && bestPenalty > 0; round += 1) {
    let improved = false;
    const selected = best.slice();
    const outside = all.filter((number) => !selected.includes(number));
    for (const inside of selected) {
      if (inside <= 2) continue;
      for (const out of outside) {
        const candidate = aplicarRegraInicio([...selected.filter((number) => number !== inside), out], salt + round + out, false);
        const currentPenalty = penalty(candidate);
        if (currentPenalty < bestPenalty) {
          best = candidate;
          bestPenalty = currentPenalty;
          improved = true;
        }
      }
    }
    if (!improved) break;
  }

  return best;
}

async function recentResultsForGeneration(env) {
  await seedInitialResults(env);
  const rows = await env.DB.prepare(`
    SELECT concurso, dezenas
    FROM resultados
    ORDER BY concurso DESC
    LIMIT 120
  `).all();

  return rows.results.map((row) => ({
    concurso: row.concurso,
    dezenas: JSON.parse(row.dezenas)
  }));
}

function learnedGenerationContext(laboratorio) {
  const estrategias = laboratorio?.estrategias || [];
  const anchorCounts = new Map();
  const topStrategies = estrategias.slice(0, 3).map((item) => item.key);
  const weakStrategies = estrategias
    .filter((item) => Number(item.taxa_11_mais || 0) <= 1 || Number(item.melhor_acerto || 0) < 11)
    .map((item) => item.key);

  const addAnchors = (dezenas, weight) => {
    for (const dezena of dezenas || []) {
      anchorCounts.set(dezena, (anchorCounts.get(dezena) || 0) + weight);
    }
  };

  addAnchors(laboratorio?.melhor?.dezenas, 5);
  estrategias.slice(0, 3).forEach((item, idx) => addAnchors(item.melhor_dezenas, 3 - idx));

  return {
    topStrategies,
    weakStrategies,
    anchors: Array.from(anchorCounts.entries())
      .sort((a, b) => b[1] - a[1] || a[0] - b[0])
      .map(([dezena]) => dezena)
      .slice(0, 10)
  };
}

function generatedGamesFromResults(results, concurso, learning = null) {
  const all = Array.from({ length: 25 }, (_, index) => index + 1);
  const freq = new Map(all.map((number) => [number, 0]));
  const lastSeen = new Map(all.map((number) => [number, 9999]));
  const somaAlvo = somaAlvoRecente(results);

  results.forEach((result, idx) => {
    const set = new Set(result.dezenas);
    for (const number of all) {
      if (set.has(number)) {
        freq.set(number, freq.get(number) + 1);
        lastSeen.set(number, Math.min(lastSeen.get(number), idx));
      }
    }
  });

  const byFreq = all.slice().sort((a, b) => freq.get(b) - freq.get(a) || a - b);
  const byLate = all.slice().sort((a, b) => lastSeen.get(b) - lastSeen.get(a) || a - b);
  const seed = (concurso * 9301 + 49297) % 233280;
  const shuffled = all.slice().sort((a, b) => ((a * seed) % 97) - ((b * seed) % 97));
  const learned = learning || {};
  const anchors = learned.anchors || [];
  const weak = new Set(learned.weakStrategies || []);
  const top = new Set(learned.topStrategies || []);
  const balanced = [
    ...anchors,
    ...byFreq.slice(0, 5),
    ...byLate.slice(0, 5),
    ...shuffled
  ];
  const qualityPenalty = (dezenas) => {
    const stats = scoreSet(dezenas);
    const rows = [
      dezenas.filter((dezena) => dezena >= 1 && dezena <= 5).length,
      dezenas.filter((dezena) => dezena >= 6 && dezena <= 10).length,
      dezenas.filter((dezena) => dezena >= 11 && dezena <= 15).length,
      dezenas.filter((dezena) => dezena >= 16 && dezena <= 20).length,
      dezenas.filter((dezena) => dezena >= 21 && dezena <= 25).length
    ];
    const miolo = dezenas.filter((dezena) => [7,8,9,12,13,14,17,18,19].includes(dezena)).length;
    let penalty = Math.abs(stats.soma - somaAlvo) * 4;
    if (stats.soma < SOMA_PRINCIPAL_MIN) penalty += (SOMA_PRINCIPAL_MIN - stats.soma) * 8;
    if (stats.soma > SOMA_PRINCIPAL_MAX) penalty += (stats.soma - SOMA_PRINCIPAL_MAX) * 8;
    if (stats.soma > SOMA_SECUNDARIA_MAX) penalty += (stats.soma - SOMA_SECUNDARIA_MAX) * 12;
    if (stats.pares < 6) penalty += (6 - stats.pares) * 8;
    if (stats.pares > 9) penalty += (stats.pares - 9) * 8;
    if (!inicioProvavel(dezenas)) penalty += 500;
    else if (!inicioForte(dezenas)) penalty += 80;
    for (const count of rows) {
      if (count === 0) penalty += 40;
      if (count > 5) penalty += (count - 5) * 10;
    }
    if (miolo < 5) penalty += (5 - miolo) * 6;
    if (miolo > 8) penalty += (miolo - 8) * 6;
    return penalty;
  };
  const optimizeGame = (dezenas, salt = 0, locked = []) => {
    const lockedSet = new Set(locked);
    let best = aplicarRegraInicio(dezenas, salt);
    let bestPenalty = qualityPenalty(best);

    for (let round = 0; round < 12 && bestPenalty > 0; round += 1) {
      let improved = false;
      const selected = best.slice();
      const outside = all.filter((number) => !selected.includes(number));
      for (const out of outside) {
        for (const inside of selected) {
          if (lockedSet.has(inside)) continue;
          const candidate = aplicarRegraInicio([...selected.filter((number) => number !== inside), out], salt + round + out);
          const penalty = qualityPenalty(candidate);
          if (penalty < bestPenalty) {
            best = candidate;
            bestPenalty = penalty;
            improved = true;
          }
        }
      }
      if (!improved) break;
    }

    return best;
  };
  const unique15 = (list, salt = 0) => {
    const source = Array.from(new Set([...list, ...byFreq, ...byLate, ...shuffled, ...all]));
    let best = optimizeGame(source.slice(0, 15), salt);
    let bestPenalty = qualityPenalty(best);

    for (let offset = 0; offset < source.length; offset += 1) {
      const candidate = optimizeGame([...source.slice(offset), ...source.slice(0, offset)].slice(0, 15), salt + offset);
      const penalty = qualityPenalty(candidate);
      if (penalty < bestPenalty) {
        best = candidate;
        bestPenalty = penalty;
      }
      if (bestPenalty === 0) {
        break;
      }
    }

    return best;
  };
  const makeSumRange = () => {
    let best = unique15(balanced, 5);
    let bestDiff = Math.abs(scoreSet(best).soma - somaAlvo);

    for (let offset = 0; offset < 25; offset += 1) {
      const candidate = unique15([...balanced.slice(offset), ...balanced.slice(0, offset), ...byFreq, ...byLate], offset);
      const diff = Math.abs(scoreSet(candidate).soma - somaAlvo);
      if (diff < bestDiff) {
        best = candidate;
        bestDiff = diff;
      }
    }

    return best;
  };

  const alternativeGame = (salt, seen) => {
    for (let attempt = 0; attempt < 300; attempt += 1) {
      const randomFn = seededRandom(concurso * 65537 + salt * 4099 + attempt * 131);
      const candidate = optimizeGame(sampleNumbersComInicio(randomFn), salt + attempt);
      const key = candidate.join("-");
      if (!seen.has(key) && qualityPenalty(candidate) <= 25) {
        return candidate;
      }
    }
    return bestAdvancedGame(results, concurso, salt, null, somaAlvo);
  };

  const atrasoBase = weak.has("atrasadas_controladas")
    ? [...byLate.slice(0, 4), ...anchors, ...byFreq.slice(0, 7), ...shuffled]
    : [...byLate, ...anchors, ...shuffled];
  const frequenciaBase = top.has("quentes_balanceadas")
    ? [...anchors, ...byFreq, ...shuffled]
    : [...byFreq, ...anchors, ...shuffled];
  const aleatorioBase = top.has("aleatorio_filtrado")
    ? [...anchors.slice(0, 4), ...shuffled]
    : shuffled;
  const teseV2Base = [
    ...anchors.slice(0, 6),
    ...byLate.slice(0, weak.has("atrasadas_controladas") ? 5 : 9),
    ...byFreq.slice(0, 6),
    ...shuffled
  ];

  const games = [
    { metodo: "M1_aleatorio_deterministico", dezenas: unique15(aleatorioBase, 1) },
    { metodo: "M2_mais_frequentes", dezenas: unique15(frequenciaBase, 2) },
    { metodo: "M3_mais_atrasadas", dezenas: unique15(atrasoBase, 3) },
    { metodo: "M4_balanceado", dezenas: unique15([...anchors, ...byFreq.slice(0, 8), ...byLate.slice(0, 7), ...shuffled], 4) },
    { metodo: "M5_soma_faixa_comum", dezenas: makeSumRange() },
    {
      metodo: "M6_filtros_combinados",
      dezenas: bestAdvancedGame(results, concurso, 6, (candidate, stats, repeticoes) => (
        stats.soma >= SOMA_PRINCIPAL_MIN && stats.soma <= SOMA_PRINCIPAL_MAX
        && stats.pares >= 7 && stats.pares <= 9
        && repeticoes >= 8 && repeticoes <= 11
      ), somaAlvo)
    },
    { metodo: "M7_cobertura_pares", dezenas: bestAdvancedGame(results, concurso, 7, null, somaAlvo) },
    {
      metodo: "M8_repeticao_controlada",
      dezenas: bestAdvancedGame(results, concurso, 8, (candidate, stats, repeticoes) => (
        repeticoes >= 8 && repeticoes <= 11
        && stats.soma >= SOMA_PRINCIPAL_MIN && stats.soma <= SOMA_PRINCIPAL_MAX
      ), somaAlvo)
    },
    { metodo: "M9_tese_v2", dezenas: unique15(teseV2Base, 9) }
  ];

  const seen = new Set();
  return games.map((game, idx) => {
    let dezenas = enforceRecommendationRules(optimizeGame(game.dezenas, (idx + 1) * 23), idx);
    let key = dezenas.join("-");
    if (seen.has(key) || qualityPenalty(dezenas) > 75) {
      dezenas = enforceRecommendationRules(alternativeGame((idx + 1) * 17, seen), idx);
      key = dezenas.join("-");
    }
    if (qualityPenalty(dezenas) > 90) {
      dezenas = enforceRecommendationRules(makeSumRange(), idx);
      key = dezenas.join("-");
    }
    seen.add(key);
    return { ...game, dezenas };
  });
}

const LAB_QTD_PADRAO = 20000;
const LAB_QTD_MAX = 20000;
const LAB_ESTRATEGIAS = [
  { key: "aleatorio_filtrado", label: "Aleatorio filtrado" },
  { key: "inicio_01_02", label: "Inicio 01/02" },
  { key: "inicio_03_04", label: "Inicio 03/04" },
  { key: "quentes_balanceadas", label: "Quentes balanceadas" },
  { key: "atrasadas_controladas", label: "Atrasadas controladas" },
  { key: "soma_190_210", label: "Soma 175-195" },
  { key: "repeticao_8_11", label: "Repeticao 8-11" },
  { key: "miolo_moldura", label: "Miolo/Moldura" }
];

function shuffledNumbers(randomFn, numbers = Array.from({ length: 25 }, (_, index) => index + 1)) {
  const copy = numbers.slice();
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(randomFn() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function fillCandidate(base, randomFn, salt = 0, permitirRaro = false) {
  const all = shuffledNumbers(randomFn);
  const dezenas = [];
  for (const dezena of [...base, ...all]) {
    if (!dezenas.includes(dezena)) {
      dezenas.push(dezena);
    }
    if (dezenas.length === 15) {
      break;
    }
  }
  return aplicarRegraInicio(dezenas, salt, permitirRaro);
}

function passesLaboratorioBasico(dezenas, perfil = "comum") {
  const { soma, pares } = scoreSet(dezenas);
  const inicio = Math.min(...dezenas);
  if (inicio > 4) return false;
  if (perfil !== "inicio_raro" && inicio > 2) return false;
  if (pares < 6 || pares > 9) return false;
  if (perfil === "soma") return soma >= SOMA_PRINCIPAL_MIN && soma <= SOMA_PRINCIPAL_MAX;
  return soma >= SOMA_PRINCIPAL_MIN && soma <= SOMA_SECUNDARIA_MAX;
}

function laboratorioContext(results) {
  const all = Array.from({ length: 25 }, (_, index) => index + 1);
  const freq = new Map(all.map((number) => [number, 0]));
  const lastSeen = new Map(all.map((number) => [number, 9999]));

  results.forEach((result, idx) => {
    const set = new Set(result.dezenas);
    for (const number of all) {
      if (set.has(number)) {
        freq.set(number, freq.get(number) + 1);
        lastSeen.set(number, Math.min(lastSeen.get(number), idx));
      }
    }
  });

  return {
    all,
    previous: results[0]?.dezenas || [],
    byFreq: all.slice().sort((a, b) => freq.get(b) - freq.get(a) || a - b),
    byLate: all.slice().sort((a, b) => lastSeen.get(b) - lastSeen.get(a) || a - b),
    pairs: recentPairs(results)
  };
}

function laboratorioCandidate(context, concurso, index, seed) {
  const estrategia = LAB_ESTRATEGIAS[index % LAB_ESTRATEGIAS.length];
  const randomFn = seededRandom(seed + concurso * 1000003 + index * 7919);
  const moldura = [1,2,3,4,5,6,10,11,15,16,20,21,22,23,24,25];
  const miolo = [7,8,9,12,13,14,17,18,19];
  const outras = context.all.filter((number) => !context.previous.includes(number));

  for (let tentativa = 0; tentativa < 60; tentativa += 1) {
    let dezenas;

    if (estrategia.key === "inicio_01_02") {
      dezenas = fillCandidate([randomFn() < 0.65 ? 1 : 2], randomFn, index + tentativa);
    } else if (estrategia.key === "inicio_03_04") {
      dezenas = fillCandidate([randomFn() < 0.75 ? 3 : 4, ...context.byFreq.slice(0, 4)], randomFn, index + tentativa, true);
    } else if (estrategia.key === "quentes_balanceadas") {
      dezenas = fillCandidate([...context.byFreq.slice(0, 8), ...context.byLate.slice(0, 3)], randomFn, index + tentativa);
    } else if (estrategia.key === "atrasadas_controladas") {
      dezenas = fillCandidate([...context.byLate.slice(0, 7), ...context.byFreq.slice(0, 5)], randomFn, index + tentativa);
    } else if (estrategia.key === "soma_190_210") {
      dezenas = fillCandidate([...context.byFreq.slice(0, 5), ...shuffledNumbers(randomFn).slice(0, 10)], randomFn, index + tentativa);
    } else if (estrategia.key === "repeticao_8_11") {
      const repetidas = shuffledNumbers(randomFn, context.previous).slice(0, 9 + Math.floor(randomFn() * 3));
      dezenas = fillCandidate([...repetidas, ...shuffledNumbers(randomFn, outras)], randomFn, index + tentativa);
    } else if (estrategia.key === "miolo_moldura") {
      dezenas = fillCandidate([
        ...shuffledNumbers(randomFn, miolo).slice(0, 6 + Math.floor(randomFn() * 2)),
        ...shuffledNumbers(randomFn, moldura).slice(0, 9)
      ], randomFn, index + tentativa);
    } else {
      dezenas = sampleNumbersComInicio(randomFn);
    }

    const perfil = estrategia.key === "soma_190_210"
      ? "soma"
      : (estrategia.key === "inicio_03_04" ? "inicio_raro" : "comum");
    if (passesLaboratorioBasico(dezenas, perfil)) {
      return { estrategia, dezenas };
    }
  }

  return { estrategia, dezenas: sampleNumbersComInicio(randomFn), fallback: true };
}

async function resultsBeforeContest(env, concurso) {
  await seedInitialResults(env);
  const rows = await env.DB.prepare(`
    SELECT concurso, dezenas
    FROM resultados
    WHERE concurso < ?
    ORDER BY concurso DESC
    LIMIT 120
  `).bind(concurso).all();

  return rows.results.map((row) => ({
    concurso: row.concurso,
    dezenas: JSON.parse(row.dezenas)
  }));
}

function emptyLabSummary(concurso, quantidade) {
  return {
    concurso,
    quantidade,
    acertos_11: 0,
    acertos_12: 0,
    acertos_13: 0,
    acertos_14: 0,
    acertos_15: 0,
    acertos_11_mais: 0,
    melhor_acerto: 0,
    media_acertos: 0
  };
}

async function conferirLaboratorioExecucao(env, execucao) {
  const resultado = await env.DB.prepare(`
    SELECT concurso, dezenas, dezenas_texto
    FROM resultados
    WHERE concurso = ?
  `).bind(execucao.concurso).first();

  if (!resultado) {
    return parseLaboratorioRow(execucao);
  }

  const history = await resultsBeforeContest(env, execucao.concurso);
  const context = laboratorioContext(history.map(row => ({ ...row, dezenas: row.dezenas.map(Number) })));
  const sorteadas = normalizeDraw(JSON.parse(resultado.dezenas));
  const audit = createLabAudit({ concurso: execucao.concurso, seed: execucao.seed, quantidade: execucao.quantidade, history, sorteadas });
  const resumo = emptyLabSummary(execucao.concurso, execucao.quantidade);
  const porEstrategia = new Map(LAB_ESTRATEGIAS.map((item) => [item.key, {
    key: item.key,
    label: item.label,
    jogos: 0,
    soma_acertos: 0,
    acertos_11: 0,
    acertos_12: 0,
    acertos_13: 0,
    acertos_14: 0,
    acertos_15: 0,
    melhor_acerto: 0,
    melhor_dezenas: []
  }]));
  let melhor = { acertos: 0, estrategia: "", dezenas: [], dezenas_acertadas: [] };

  for (let index = 0; index < execucao.quantidade; index += 1) {
    const candidate = laboratorioCandidate(context, execucao.concurso, index, execucao.seed);
    const acertadas = audit.record(candidate.dezenas, candidate.estrategia.key, candidate.fallback);
    const acertos = acertadas.length;
    const stat = porEstrategia.get(candidate.estrategia.key);

    stat.jogos += 1;
    stat.soma_acertos += acertos;
    if (acertos >= 11) {
      resumo.acertos_11_mais += 1;
    }
    if (acertos >= 11 && acertos <= 15) {
      resumo[`acertos_${acertos}`] += 1;
      stat[`acertos_${acertos}`] += 1;
    }
    if (acertos > stat.melhor_acerto) {
      stat.melhor_acerto = acertos;
      stat.melhor_dezenas = candidate.dezenas;
    }
    if (acertos > melhor.acertos) {
      melhor = {
        acertos,
        estrategia: candidate.estrategia.label,
        dezenas: candidate.dezenas,
        dezenas_acertadas: acertadas
      };
    }
  }

  resumo.auditoria = await audit.finish();
  resumo.melhor_acerto = melhor.acertos;
  resumo.media_acertos = Number((Array.from(porEstrategia.values()).reduce((acc, item) => acc + item.soma_acertos, 0) / execucao.quantidade).toFixed(4));

  const estrategias = Array.from(porEstrategia.values())
    .map((item) => ({
      ...item,
      media_acertos: item.jogos ? Number((item.soma_acertos / item.jogos).toFixed(4)) : 0,
      taxa_11_mais: item.jogos ? Number((((item.acertos_11 + item.acertos_12 + item.acertos_13 + item.acertos_14 + item.acertos_15) * 100) / item.jogos).toFixed(4)) : 0,
      score: (item.acertos_15 * 100000) + (item.acertos_14 * 7000) + (item.acertos_13 * 600) + (item.acertos_12 * 55) + (item.acertos_11 * 5) + item.soma_acertos
    }))
    .sort((a, b) => b.score - a.score || b.media_acertos - a.media_acertos);

  const melhorJson = {
    ...melhor,
    dezenas_texto: dezenasTexto(melhor.dezenas),
    dezenas_acertadas_texto: dezenasTexto(melhor.dezenas_acertadas)
  };

  await env.DB.prepare(`
    UPDATE laboratorio_execucoes
    SET status = 'conferido',
        conferido_em = CURRENT_TIMESTAMP,
        resumo_json = ?,
        estrategias_json = ?,
        melhor_json = ?
    WHERE id = ?
  `).bind(
    JSON.stringify(resumo),
    JSON.stringify(estrategias),
    JSON.stringify(melhorJson),
    execucao.id
  ).run();

  return {
    ...execucao,
    status: "conferido",
    conferido_em: new Date().toISOString(),
    resumo,
    estrategias,
    melhor: melhorJson
  };
}

async function conferirLaboratoriosPendentes(env) {
  await ensureLaboratorioTables(env);
  const rows = await env.DB.prepare(`
    SELECT laboratorio_execucoes.*
    FROM laboratorio_execucoes
    JOIN resultados ON resultados.concurso = laboratorio_execucoes.concurso
    WHERE laboratorio_execucoes.status = 'aguardando_resultado'
    ORDER BY laboratorio_execucoes.concurso DESC
    LIMIT 1
  `).all();
  const conferidos = [];

  for (const row of rows.results) {
    const result = await conferirLaboratorioExecucao(env, row);
    if (result?.status === "conferido") {
      conferidos.push(result.concurso);
    }
  }

  return conferidos;
}

async function sincronizarLaboratorios(env, proximoConcurso) {
  await ensureLaboratorioTables(env);
  const recentes = await env.DB.prepare(`
    SELECT concurso
    FROM resultados
    WHERE concurso >= ?
      AND concurso < ?
      AND concurso NOT IN (SELECT concurso FROM laboratorio_execucoes)
    ORDER BY concurso ASC
    LIMIT 8
  `).bind(Math.max(1, Number(proximoConcurso || 1) - 7), proximoConcurso).all();

  for (const row of recentes.results) {
    await prepararLaboratorioAutomatico(env, row.concurso);
  }

  const conferidos = await conferirLaboratoriosPendentes(env);
  const proximo = await prepararLaboratorioAutomatico(env, proximoConcurso);
  return { conferidos, proximo };
}

async function prepararLaboratorioAutomatico(env, concurso, quantidade = LAB_QTD_PADRAO) {
  await ensureLaboratorioTables(env);
  const safeQuantidade = Math.min(Math.max(Number(quantidade || LAB_QTD_PADRAO), 1000), LAB_QTD_MAX);
  const existing = await env.DB.prepare(`
    SELECT *
    FROM laboratorio_execucoes
    WHERE concurso = ?
  `).bind(concurso).first();

  if (existing) {
    return parseLaboratorioRow(existing);
  }

  const seed = concurso * 104729 + safeQuantidade * 17;
  const insert = await env.DB.prepare(`
    INSERT INTO laboratorio_execucoes (concurso, quantidade, seed, status)
    VALUES (?, ?, ?, 'aguardando_resultado')
  `).bind(concurso, safeQuantidade, seed).run();

  return {
    id: insert.meta.last_row_id,
    concurso,
    quantidade: safeQuantidade,
    seed,
    status: "aguardando_resultado",
    criado_em: new Date().toISOString(),
    conferido_em: null,
    resumo: null,
    estrategias: [],
    melhor: null
  };
}

async function rodarLaboratorio(request, env) {
  await ensureLaboratorioTables(env);
  await conferirLaboratoriosPendentes(env);

  const body = await readJson(request);
  const latest = await latestResult(env);
  const concurso = Number(body.concurso || (latest ? latest.concurso + 1 : 1));
  const quantidade = Math.min(Math.max(Number(body.quantidade || LAB_QTD_PADRAO), 1000), LAB_QTD_MAX);
  const execucao = await prepararLaboratorioAutomatico(env, concurso, quantidade);

  const conferida = await conferirLaboratorioExecucao(env, execucao);
  return json({ ok: true, laboratorio: conferida });
}

async function generateNextContestGames(env, concurso) {
  const results = await recentResultsForGeneration(env);
  const labsRecentes = await laboratoriosConferidosRecentes(env, 8);
  const learning = learnedGenerationContext(aggregateLaboratorios(labsRecentes) || labsRecentes[0]);
  const games = generatedGamesFromResults(results, concurso, learning);

  for (const game of games) {
    const stats = scoreSet(game.dezenas);
    await env.DB.prepare(`
      INSERT INTO jogos_sistema (concurso, metodo, dezenas, dezenas_texto, soma, pares, impares)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(concurso, metodo) DO UPDATE SET
        dezenas = excluded.dezenas,
        dezenas_texto = excluded.dezenas_texto,
        soma = excluded.soma,
        pares = excluded.pares,
        impares = excluded.impares,
        criado_em = CURRENT_TIMESTAMP
    `).bind(
      concurso,
      game.metodo,
      JSON.stringify(game.dezenas),
      dezenasTexto(game.dezenas),
      stats.soma,
      stats.pares,
      stats.impares
    ).run();
  }

  return games;
}

async function register(request, env) {
  const body = await readJson(request);
  const nome = String(body.nome || "").trim();
  const email = normalizeEmail(body.email);
  const senha = String(body.senha || "");

  if (nome.length < 2) {
    return error("Informe o nome.");
  }

  if (!email.includes("@")) {
    return error("Informe um email valido.");
  }

  if (senha.length < 6) {
    return error("A senha precisa ter pelo menos 6 caracteres.");
  }

  const senhaHash = await hashPassword(senha);

  try {
    await env.DB.prepare(
      "INSERT INTO usuarios (nome, email, senha_hash) VALUES (?, ?, ?)"
    ).bind(nome, email, senhaHash).run();
    const user = await env.DB.prepare(
      "SELECT id, nome, email FROM usuarios WHERE email = ?"
    ).bind(email).first();
    const token = createToken();
    const expiraEm = tokenExpirationDate();

    await env.DB.prepare(
      "INSERT INTO sessoes (token, usuario_id, expira_em) VALUES (?, ?, ?)"
    ).bind(token, user.id, expiraEm).run();

    return json({
      ok: true,
      token,
      user
    }, 201);
  } catch (err) {
    if (String(err.message || "").includes("UNIQUE")) {
      return error("Este email ja esta cadastrado.", 409);
    }

    throw err;
  }
}

async function login(request, env) {
  const body = await readJson(request);
  const email = normalizeEmail(body.email);
  const senha = String(body.senha || "");
  const user = await env.DB.prepare(
    "SELECT id, nome, email, senha_hash FROM usuarios WHERE email = ?"
  ).bind(email).first();

  if (!user || !(await verifyPassword(senha, user.senha_hash))) {
    return error("Email ou senha invalidos.", 401);
  }

  const token = createToken();
  const expiraEm = tokenExpirationDate();

  await env.DB.prepare(
    "INSERT INTO sessoes (token, usuario_id, expira_em) VALUES (?, ?, ?)"
  ).bind(token, user.id, expiraEm).run();

  return json({
    ok: true,
    token,
    user: { id: user.id, nome: user.nome, email: user.email }
  });
}

async function logout(request, env) {
  const token = getBearerToken(request);

  if (token) {
    await env.DB.prepare("DELETE FROM sessoes WHERE token = ?").bind(token).run();
  }

  return json({ ok: true });
}

async function cleanupExpiredSessions(env) {
  const result = await env.DB.prepare(
    "DELETE FROM sessoes WHERE datetime(expira_em) <= datetime('now')"
  ).run();

  return result.meta.changes || 0;
}

async function listJogos(user, env) {
  const result = await env.DB.prepare(`
    SELECT id, concurso, metodo, dezenas, dezenas_texto, status, observacao,
           manter_salvo, descartar_apos_rodadas, criado_em, atualizado_em
    FROM jogos
    WHERE usuario_id = ?
    ORDER BY datetime(criado_em) DESC
    LIMIT 1000
  `).bind(user.id).all();

  const jogos = result.results.map((jogo) => ({
    ...jogo,
    manter_salvo: Boolean(jogo.manter_salvo),
    dezenas: JSON.parse(jogo.dezenas),
    conferencias: []
  }));
  const ids = jogos.map((jogo) => jogo.id);

  if (ids.length) {
    const placeholders = ids.map(() => "?").join(",");
    const confResult = await env.DB.prepare(`
      SELECT conferencias.jogo_id,
             conferencias.concurso,
             conferencias.dezenas_jogadas,
             conferencias.dezenas_sorteadas,
             conferencias.dezenas_acertadas,
             conferencias.acertos,
             conferencias.metodo,
             conferencias.conferido_em
      FROM conferencias
      JOIN jogos ON jogos.id = conferencias.jogo_id
      WHERE jogos.usuario_id = ? AND conferencias.jogo_id IN (${placeholders})
      ORDER BY conferencias.concurso ASC
    `).bind(user.id, ...ids).all();
    const byGame = new Map(jogos.map((jogo) => [jogo.id, jogo]));

    for (const conferencia of confResult.results) {
      const jogo = byGame.get(conferencia.jogo_id);

      if (jogo) {
        const rodada = jogo.conferencias.length + 1;
        const descartadoAposRodada = !jogo.manter_salvo && rodada >= Number(jogo.descartar_apos_rodadas || 2);
        jogo.conferencias.push({
          rodada,
          concurso: conferencia.concurso,
          dezenas_jogadas: conferencia.dezenas_jogadas || jogo.dezenas_texto,
          dezenas_sorteadas: conferencia.dezenas_sorteadas,
          dezenas_acertadas: conferencia.dezenas_acertadas || "",
          acertos: conferencia.acertos,
          metodo: conferencia.metodo || jogo.metodo,
          retencao: descartadoAposRodada ? "descartado" : "mantido",
          conferido_em: conferencia.conferido_em
        });
      }
    }

    for (const jogo of jogos) {
      jogo.conferencias.sort((a, b) => b.concurso - a.concurso);
    }
  }

  return json({
    ok: true,
    jogos,
    indicadores_rodada: await indicadoresRodada(user.id, env),
    aprendizado_origens: await aprendizadoOrigens(user.id, env)
  });
}

async function createJogo(request, user, env) {
  const body = await readJson(request);
  let dezenas;

  try {
    dezenas = normalizeDezenas(body.dezenas || body.dezenas_texto);
  } catch (err) {
    return error(err.message);
  }

  if (!inicioProvavel(dezenas)) {
    return error("Jogo eliminado pela regra de inicio: a menor dezena precisa ser 01, 02, 03 ou 04.");
  }

  const concurso = body.concurso ? Number(body.concurso) : null;
  const metodo = String(body.metodo || "").trim() || null;
  const observacao = String(body.observacao || "").trim() || null;
  const manterSalvo = body.manter_salvo ? 1 : 0;
  const descartarAposRodadas = Number(body.descartar_apos_rodadas || 2);
  const texto = dezenasTexto(dezenas);
  const result = await env.DB.prepare(`
    INSERT INTO jogos (
      usuario_id, concurso, metodo, dezenas, dezenas_texto, observacao,
      manter_salvo, descartar_apos_rodadas
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    user.id,
    concurso,
    metodo,
    JSON.stringify(dezenas),
    texto,
    observacao,
    manterSalvo,
    Math.max(1, descartarAposRodadas)
  ).run();

  return json({
    ok: true,
    jogo: {
      id: result.meta.last_row_id,
      concurso,
      metodo,
      dezenas,
      dezenas_texto: texto,
      status: "salvo",
      observacao,
      manter_salvo: Boolean(manterSalvo),
      descartar_apos_rodadas: Math.max(1, descartarAposRodadas)
    }
  }, 201);
}

async function createFechamento(request, user, env) {
  const body = await readJson(request);
  let dezenas;
  try {
    dezenas = normalizeDezenas(body.dezenas);
  } catch (err) {
    return error(err.message);
  }
  if (dezenas.length < 16 || dezenas.length > 20) {
    return error("O grupo do fechamento precisa ter entre 16 e 20 dezenas.");
  }
  const jogos = Array.isArray(body.jogos) ? body.jogos.map(normalizeDezenas) : [];
  if (!jogos.length || jogos.some((jogo) => jogo.length !== 15)) {
    return error("Informe os jogos de 15 dezenas gerados para o fechamento.");
  }
  const concurso = Number(body.concurso || 0);
  if (!concurso) return error("Informe o concurso alvo do fechamento.");
  const texto = dezenasTexto(dezenas);
  const existente = await env.DB.prepare(`
    SELECT id FROM fechamentos
    WHERE usuario_id = ? AND concurso = ? AND dezenas_texto = ?
  `).bind(user.id, concurso, texto).first();
  if (existente) return json({ ok: true, fechamento_id: existente.id, existente: true });
  const result = await env.DB.prepare(`
    INSERT INTO fechamentos (
      usuario_id, concurso, tamanho_grupo, dezenas, dezenas_texto, jogos, quantidade_jogos
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).bind(
    user.id, concurso, dezenas.length, JSON.stringify(dezenas), texto,
    JSON.stringify(jogos), jogos.length
  ).run();
  return json({ ok: true, fechamento_id: result.meta.last_row_id, existente: false }, 201);
}

async function listFechamentos(user, env) {
  const rows = await env.DB.prepare(`
    SELECT id, concurso, tamanho_grupo, dezenas, dezenas_texto, quantidade_jogos, criado_em
    FROM fechamentos WHERE usuario_id = ?
    ORDER BY concurso DESC, id DESC LIMIT 50
  `).bind(user.id).all();
  const itens = [];
  for (const row of rows.results) {
    const conf = await env.DB.prepare(`
      SELECT concurso, dezenas_sorteadas, dezenas_acertadas_grupo, acertos_grupo,
             melhor_acerto_jogos, garantia_14_ativada, conferido_em
      FROM fechamento_conferencias WHERE fechamento_id = ?
      ORDER BY concurso DESC
    `).bind(row.id).all();
    itens.push({
      ...row,
      dezenas: JSON.parse(row.dezenas),
      conferencias: conf.results.map((item) => ({
        ...item,
        garantia_14_ativada: Boolean(item.garantia_14_ativada)
      }))
    });
  }
  return json({ ok: true, fechamentos: itens });
}

async function conferirFechamentos(env, userId = null, concursoEspecifico = null) {
  const filtroUsuario = userId ? "AND fechamentos.usuario_id = ?" : "";
  const filtroConcurso = concursoEspecifico ? "AND resultados.concurso = ?" : "";
  const params = [];
  if (userId) params.push(userId);
  if (concursoEspecifico) params.push(concursoEspecifico);
  const rows = await env.DB.prepare(`
    SELECT fechamentos.id, fechamentos.dezenas, fechamentos.jogos,
           resultados.concurso, resultados.dezenas AS sorteadas, resultados.dezenas_texto
    FROM fechamentos
    JOIN resultados ON resultados.concurso >= fechamentos.concurso
    LEFT JOIN fechamento_conferencias
      ON fechamento_conferencias.fechamento_id = fechamentos.id
     AND fechamento_conferencias.concurso = resultados.concurso
    WHERE fechamento_conferencias.id IS NULL
      ${filtroUsuario}
      ${filtroConcurso}
    ORDER BY resultados.concurso ASC
  `).bind(...params).all();
  let novas = 0;
  for (const row of rows.results) {
    const grupo = new Set(JSON.parse(row.dezenas));
    const jogos = JSON.parse(row.jogos);
    const sorteadas = JSON.parse(row.sorteadas);
    const sorteadasSet = new Set(sorteadas);
    const acertadas = sorteadas.filter((dezena) => grupo.has(dezena)).sort((a, b) => a - b);
    const melhor = jogos.reduce((maximo, jogo) => (
      Math.max(maximo, jogo.reduce((total, dezena) => total + (sorteadasSet.has(dezena) ? 1 : 0), 0))
    ), 0);
    await env.DB.prepare(`
      INSERT OR IGNORE INTO fechamento_conferencias (
        fechamento_id, concurso, dezenas_sorteadas, dezenas_acertadas_grupo,
        acertos_grupo, melhor_acerto_jogos, garantia_14_ativada
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).bind(
      row.id, row.concurso, row.dezenas_texto, dezenasTexto(acertadas),
      acertadas.length, melhor, acertadas.length === 15 && melhor >= 14 ? 1 : 0
    ).run();
    novas += 1;
  }
  return novas;
}

async function updateJogo(request, user, env, id) {
  const body = await readJson(request);
  const status = String(body.status || "").trim();
  const observacao = body.observacao === undefined ? undefined : String(body.observacao || "").trim();
  const manterSalvo = body.manter_salvo === undefined ? null : (body.manter_salvo ? 1 : 0);
  const allowedStatuses = new Set(["salvo", "jogado", "conferido", "cancelado"]);

  if (status && !allowedStatuses.has(status)) {
    return error("Status invalido.");
  }

  const existing = await env.DB.prepare(
    "SELECT id FROM jogos WHERE id = ? AND usuario_id = ?"
  ).bind(id, user.id).first();

  if (!existing) {
    return error("Jogo nao encontrado.", 404);
  }

  await env.DB.prepare(`
    UPDATE jogos
    SET status = COALESCE(NULLIF(?, ''), status),
        observacao = COALESCE(?, observacao),
        manter_salvo = COALESCE(?, manter_salvo),
        atualizado_em = CURRENT_TIMESTAMP
    WHERE id = ? AND usuario_id = ?
  `).bind(status, observacao, manterSalvo, id, user.id).run();

  return json({ ok: true });
}

async function deleteJogo(user, env, id) {
  await env.DB.prepare(
    "DELETE FROM jogos WHERE id = ? AND usuario_id = ?"
  ).bind(id, user.id).run();

  return json({ ok: true });
}

async function indicadoresRodada(userId, env) {
  const latest = await env.DB.prepare(`
    SELECT MAX(conferencias.concurso) AS concurso
    FROM conferencias
    JOIN jogos ON jogos.id = conferencias.jogo_id
    WHERE jogos.usuario_id = ?
  `).bind(userId).first();

  if (!latest || !latest.concurso) {
    return null;
  }

  const rows = await env.DB.prepare(`
    SELECT conferencias.concurso,
           conferencias.acertos,
           conferencias.dezenas_jogadas,
           conferencias.dezenas_sorteadas,
           conferencias.dezenas_acertadas,
           COALESCE(conferencias.metodo, jogos.metodo, 'Painel') AS metodo,
           jogos.id AS jogo_id,
           jogos.status
    FROM conferencias
    JOIN jogos ON jogos.id = conferencias.jogo_id
    WHERE jogos.usuario_id = ? AND conferencias.concurso = ?
    ORDER BY conferencias.acertos DESC, jogos.id ASC
  `).bind(userId, latest.concurso).all();

  if (!rows.results.length) {
    return null;
  }

  const total = rows.results.reduce((acc, row) => acc + Number(row.acertos || 0), 0);
  const media = total / rows.results.length;
  const best = rows.results[0];
  const origemStats = new Map();

  for (const row of rows.results) {
    const metodo = row.metodo || "Painel";
    const current = origemStats.get(metodo) || { metodo, total: 0, jogos: 0, max: 0 };
    current.total += Number(row.acertos || 0);
    current.jogos += 1;
    current.max = Math.max(current.max, Number(row.acertos || 0));
    origemStats.set(metodo, current);
  }

  const melhorOrigem = [...origemStats.values()]
    .map((item) => ({ ...item, media: item.total / item.jogos }))
    .sort((a, b) => b.media - a.media || b.max - a.max || a.metodo.localeCompare(b.metodo))[0];

  return {
    concurso: latest.concurso,
    total_jogos: rows.results.length,
    media_acertos: Number(media.toFixed(2)),
    melhor_jogo: {
      jogo_id: best.jogo_id,
      metodo: best.metodo,
      acertos: best.acertos,
      dezenas_jogadas: best.dezenas_jogadas,
      dezenas_sorteadas: best.dezenas_sorteadas,
      dezenas_acertadas: best.dezenas_acertadas,
      status: best.status
    },
    melhor_origem: melhorOrigem
      ? {
          metodo: melhorOrigem.metodo,
          media_acertos: Number(melhorOrigem.media.toFixed(2)),
          melhor_acerto: melhorOrigem.max,
          total_jogos: melhorOrigem.jogos
        }
      : null
  };
}

function calcularCombinacaoRecomendada(ranking, pesos, totalJogos = 10) {
  const maxOrigens = 5;
  const maxPorOrigem = Math.ceil(totalJogos * 0.4);
  const candidatosBase = ranking.filter((item) => !item.penalizado && item.jogos >= 5);
  const candidatos = (candidatosBase.length ? candidatosBase : ranking)
    .slice(0, maxOrigens)
    .map((item) => {
      const peso = Number(pesos[item.origem] || 0);
      const bonusTendencia = item.tendencia > 0 ? Math.min(item.tendencia * 0.04, 0.08) : 0;
      const bonusEstabilidade = item.estabilidade <= 1.2 ? 0.06 : item.estabilidade <= 1.6 ? 0.03 : 0;
      const penalizacao = item.penalizado ? 0.45 : 1;
      const prioridade = Math.max(0.03, (peso + bonusTendencia + bonusEstabilidade) * penalizacao);

      return { item, prioridade };
    });

  if (!candidatos.length) {
    return null;
  }

  const totalPrioridade = candidatos.reduce((acc, atual) => acc + atual.prioridade, 0) || 1;
  let alocados = candidatos.map((atual) => {
    const bruto = (atual.prioridade / totalPrioridade) * totalJogos;
    return {
      item: atual.item,
      quantidade: Math.max(1, Math.min(maxPorOrigem, Math.floor(bruto))),
      resto: bruto - Math.floor(bruto)
    };
  });

  while (alocados.reduce((acc, atual) => acc + atual.quantidade, 0) > totalJogos) {
    const alvo = alocados
      .filter((atual) => atual.quantidade > 1)
      .sort((a, b) => a.resto - b.resto || a.item.score - b.item.score)[0];
    if (!alvo) break;
    alvo.quantidade -= 1;
  }

  while (alocados.reduce((acc, atual) => acc + atual.quantidade, 0) < totalJogos) {
    const alvo = alocados
      .filter((atual) => atual.quantidade < maxPorOrigem)
      .sort((a, b) => b.resto - a.resto || b.item.score - a.item.score)[0] || alocados[0];
    alvo.quantidade += 1;
  }

  alocados = alocados
    .filter((atual) => atual.quantidade > 0)
    .sort((a, b) => b.quantidade - a.quantidade || b.item.score - a.item.score);

  const itens = alocados.map(({ item, quantidade }) => {
    const motivos = [];
    if (item.freq_13_mais >= 1) motivos.push(`${item.freq_13_mais}% com 13+`);
    if (item.freq_12_mais >= 18) motivos.push(`${item.freq_12_mais}% com 12+`);
    if (item.freq_11_mais >= 10) motivos.push(`${item.freq_11_mais}% com 11+`);
    if (item.estabilidade <= 1.5) motivos.push(`estabilidade ${item.estabilidade}`);
    if (item.tendencia > 0.25) motivos.push(`tendencia ${item.tendencia_label}`);
    if (item.penalizado) motivos.push("abaixo do minimo util de 11+");

    return {
      origem: item.origem,
      quantidade,
      peso: Number((pesos[item.origem] || 0).toFixed(4)),
      media_acertos: item.media_acertos,
      alvo_minimo: "11+",
      faixa_ideal: "13-14",
      estabilidade: item.estabilidade,
      tendencia: item.tendencia,
      tendencia_label: item.tendencia_label,
      confianca: item.confianca,
      justificativa: motivos.slice(0, 3).join(" · ") || "mantido para diversificar os perfis"
    };
  });

  return {
    total_jogos: itens.reduce((acc, item) => acc + item.quantidade, 0),
    max_origens: maxOrigens,
    regra: "Distribuicao com limite de concentracao, minimo util 11+ e prioridade para perfis com sinais de 13+.",
    itens
  };
}

async function aprendizadoOrigens(userId, env) {
  const janelaConcursos = 60;
  const meiaVidaConcursos = 18;
  const minimoConfiavel = 5;
  const latest = await env.DB.prepare(`
    SELECT MAX(conferencias.concurso) AS concurso
    FROM conferencias
    JOIN jogos ON jogos.id = conferencias.jogo_id
    WHERE jogos.usuario_id = ?
  `).bind(userId).first();

  if (!latest || !latest.concurso) {
    return null;
  }

  const concursoMinimo = Math.max(1, Number(latest.concurso) - janelaConcursos + 1);
  const result = await env.DB.prepare(`
    SELECT conferencias.concurso,
           conferencias.acertos,
           conferencias.dezenas_jogadas,
           COALESCE(conferencias.metodo, jogos.metodo, 'Painel') AS metodo
    FROM conferencias
    JOIN jogos ON jogos.id = conferencias.jogo_id
    WHERE jogos.usuario_id = ? AND conferencias.concurso >= ?
    ORDER BY conferencias.concurso DESC, conferencias.id DESC
    LIMIT 500
  `).bind(userId, concursoMinimo).all();

  if (!result.results.length) {
    return null;
  }

  const grupos = new Map();

  for (const row of result.results) {
    const origem = origemMetodo(row.metodo);
    const grupo = grupos.get(origem) || {
      origem,
      acertos: [],
      soma: [],
      pares: [],
      impares: [],
      moldura: [],
      miolo: [],
      pesos: [],
      recentes: [],
      anteriores: []
    };
    const acertos = Number(row.acertos || 0);
    const distancia = Math.max(0, Number(latest.concurso) - Number(row.concurso || latest.concurso));
    const pesoTemporal = Math.pow(0.5, distancia / meiaVidaConcursos);
    grupo.acertos.push(acertos);
    grupo.pesos.push(pesoTemporal);
    if (distancia < Math.ceil(janelaConcursos / 2)) grupo.recentes.push(acertos);
    else grupo.anteriores.push(acertos);

    if (row.dezenas_jogadas) {
      try {
        const stats = statsDezenasTexto(row.dezenas_jogadas);
        grupo.soma.push({ valor: stats.soma, peso: pesoTemporal });
        grupo.pares.push({ valor: stats.pares, peso: pesoTemporal });
        grupo.impares.push({ valor: stats.impares, peso: pesoTemporal });
        grupo.moldura.push({ valor: stats.moldura, peso: pesoTemporal });
        grupo.miolo.push({ valor: stats.miolo, peso: pesoTemporal });
      } catch {}
    }

    grupos.set(origem, grupo);
  }

  const mediaPonderada = (valores, pesos) => {
    const totalPeso = pesos.reduce((acc, peso) => acc + peso, 0) || 1;
    return valores.reduce((acc, valor, idx) => acc + (valor * pesos[idx]), 0) / totalPeso;
  };
  const mediaPonderadaObjetos = (itens) => {
    const totalPeso = itens.reduce((acc, item) => acc + item.peso, 0) || 1;
    return itens.reduce((acc, item) => acc + (item.valor * item.peso), 0) / totalPeso;
  };
  const desvioPonderado = (valores, pesos, m) => {
    const totalPeso = pesos.reduce((acc, peso) => acc + peso, 0) || 1;
    return Math.sqrt(valores.reduce((acc, valor, idx) => acc + (((valor - m) ** 2) * pesos[idx]), 0) / totalPeso);
  };

  const ranking = [...grupos.values()].map((grupo) => {
    const jogos = grupo.acertos.length;
    const mediaAcertos = mediaPonderada(grupo.acertos, grupo.pesos);
    const desvio = desvioPonderado(grupo.acertos, grupo.pesos, mediaAcertos);
    const pesoTotal = grupo.pesos.reduce((acc, peso) => acc + peso, 0) || 1;
    const freq11 = grupo.acertos.reduce((acc, valor, idx) => acc + (valor >= 11 ? grupo.pesos[idx] : 0), 0) / pesoTotal;
    const freq12 = grupo.acertos.reduce((acc, valor, idx) => acc + (valor >= 12 ? grupo.pesos[idx] : 0), 0) / pesoTotal;
    const freq13 = grupo.acertos.reduce((acc, valor, idx) => acc + (valor >= 13 ? grupo.pesos[idx] : 0), 0) / pesoTotal;
    const freq14 = grupo.acertos.reduce((acc, valor, idx) => acc + (valor >= 14 ? grupo.pesos[idx] : 0), 0) / pesoTotal;
    const mediaRecente = grupo.recentes.length ? media(grupo.recentes) : mediaAcertos;
    const mediaAnterior = grupo.anteriores.length ? media(grupo.anteriores) : mediaRecente;
    const tendencia = mediaRecente - mediaAnterior;
    const penalizacao11 = freq11 < 0.18 ? (0.18 - freq11) * 5.0 : 0;
    const bonusIdeal = (freq13 * 6.0) + (freq14 * 10.0);
    const penalizacaoAmostra = jogos < minimoConfiavel ? (minimoConfiavel - jogos) * 0.18 : 0;
    const scoreBase = (freq11 * 4.0) + (freq12 * 5.5) + bonusIdeal - (desvio * 0.25) + (tendencia * 0.55);
    const score = scoreBase - penalizacao11 - penalizacaoAmostra;
    const tendenciaLabel = tendencia > 0.25 ? "subindo" : tendencia < -0.25 ? "caindo" : "estavel";

    return {
      origem: grupo.origem,
      jogos,
      media_acertos: Number(mediaAcertos.toFixed(2)),
      freq_11_mais: Number((freq11 * 100).toFixed(1)),
      freq_12_mais: Number((freq12 * 100).toFixed(1)),
      freq_13_mais: Number((freq13 * 100).toFixed(1)),
      freq_14_mais: Number((freq14 * 100).toFixed(1)),
      alvo_minimo: "11+",
      faixa_ideal: "13-14",
      estabilidade: Number(desvio.toFixed(2)),
      soma_media: grupo.soma.length ? Number(mediaPonderadaObjetos(grupo.soma).toFixed(1)) : null,
      pares_media: grupo.pares.length ? Number(mediaPonderadaObjetos(grupo.pares).toFixed(1)) : null,
      impares_media: grupo.impares.length ? Number(mediaPonderadaObjetos(grupo.impares).toFixed(1)) : null,
      moldura_media: grupo.moldura.length ? Number(mediaPonderadaObjetos(grupo.moldura).toFixed(1)) : null,
      miolo_media: grupo.miolo.length ? Number(mediaPonderadaObjetos(grupo.miolo).toFixed(1)) : null,
      tendencia: Number(tendencia.toFixed(2)),
      tendencia_label: tendenciaLabel,
      confianca: jogos >= 20 ? "alta" : jogos >= minimoConfiavel ? "media" : "baixa",
      penalizado: freq11 < 0.18 || jogos < minimoConfiavel,
      score: Number(score.toFixed(4))
    };
  }).sort((a, b) => b.score - a.score || b.media_acertos - a.media_acertos || a.estabilidade - b.estabilidade);

  const scoresPositivos = ranking.map((item) => {
    const base = Math.max(item.score, 0.08);
    const fatorConfianca = item.confianca === "alta" ? 1 : item.confianca === "media" ? 0.75 : 0.35;
    const fatorPenalizacao = item.penalizado ? 0.45 : 1;
    return base * fatorConfianca * fatorPenalizacao;
  });
  const totalScores = scoresPositivos.reduce((acc, valor) => acc + valor, 0) || 1;
  const pesos = Object.fromEntries(ranking.map((item, idx) => [
    item.origem,
    Number((scoresPositivos[idx] / totalScores).toFixed(4))
  ]));
  const confiaveis = ranking.filter((item) => item.jogos >= minimoConfiavel);
  const baseConfiavel = confiaveis.length ? confiaveis : ranking;
  const maisEstavel = baseConfiavel.slice().sort((a, b) => a.estabilidade - b.estabilidade || b.media_acertos - a.media_acertos)[0];
  const melhorMedia = baseConfiavel.slice().sort((a, b) => b.freq_13_mais - a.freq_13_mais || b.freq_12_mais - a.freq_12_mais || b.freq_11_mais - a.freq_11_mais)[0];
  const priorizar = baseConfiavel.slice().sort((a, b) => b.score - a.score || b.tendencia - a.tendencia)[0];
  const evitar = ranking.slice().reverse().find((item) => item.penalizado) || ranking[ranking.length - 1];
  const recomendacaoPerfis = [priorizar?.origem, maisEstavel?.origem, melhorMedia?.origem]
    .filter(Boolean)
    .filter((origem, idx, arr) => arr.indexOf(origem) === idx);
  const combinacaoRecomendada = calcularCombinacaoRecomendada(ranking, pesos, 10);

  return {
    janela_concursos: janelaConcursos,
    ultimo_concurso: latest.concurso,
    meia_vida_concursos: meiaVidaConcursos,
    minimo_confiavel: minimoConfiavel,
    alvo_minimo: "11+",
    faixa_ideal: "13-14",
    total_conferencias: result.results.length,
    ranking,
    pesos,
    mais_estavel: maisEstavel ? maisEstavel.origem : null,
    melhor_media: melhorMedia ? melhorMedia.origem : null,
    sugestao_priorizar: priorizar ? priorizar.origem : null,
    evitar: evitar ? evitar.origem : null,
    recomendacao_perfis: recomendacaoPerfis,
    combinacao_recomendada: combinacaoRecomendada
  };
}

async function cleanupExpiredGames(env, userId = null) {
  const params = [];
  const userFilter = userId ? "AND jogos.usuario_id = ?" : "";

  if (userId) {
    params.push(userId);
  }

  const result = await env.DB.prepare(`
    SELECT jogos.id
    FROM jogos
    LEFT JOIN conferencias ON conferencias.jogo_id = jogos.id
    WHERE jogos.manter_salvo = 0
      AND jogos.status IN ('salvo', 'jogado', 'conferido')
      ${userFilter}
    GROUP BY jogos.id, jogos.descartar_apos_rodadas
    HAVING COUNT(conferencias.id) >= jogos.descartar_apos_rodadas
  `).bind(...params).all();
  const ids = result.results.map((row) => row.id);

  if (!ids.length) {
    return 0;
  }

  const placeholders = ids.map(() => "?").join(",");
  await env.DB.prepare(`
    UPDATE jogos
    SET status = 'cancelado', atualizado_em = CURRENT_TIMESTAMP
    WHERE id IN (${placeholders})
  `).bind(...ids).run();
  return ids.length;
}

async function conferirDuasRodadas(user, env) {
  await seedInitialResults(env);
  await conferirFechamentos(env, user.id);
  const latestRows = await env.DB.prepare(`
    SELECT concurso, data_sorteio, dezenas, dezenas_texto
    FROM resultados
    ORDER BY concurso DESC
    LIMIT 2
  `).all();
  const rodadas = latestRows.results.map((row) => ({
    concurso: row.concurso,
    data: row.data_sorteio,
    dezenas: JSON.parse(row.dezenas),
    dezenas_texto: row.dezenas_texto
  }));
  const result = await env.DB.prepare(`
    SELECT id, dezenas, dezenas_texto, metodo
    FROM jogos
    WHERE usuario_id = ? AND status IN ('salvo', 'jogado', 'conferido')
    ORDER BY datetime(criado_em) DESC
    LIMIT 200
  `).bind(user.id).all();
  let novas = 0;
  let atualizadas = 0;
  const resumo = [];

  for (const jogo of result.results) {
      const dezenasJogo = JSON.parse(jogo.dezenas);
      const dezenas = new Set(dezenasJogo);

      for (const rodada of rodadas) {
      const acertadas = rodada.dezenas.filter((dezena) => dezenas.has(dezena)).sort((a, b) => a - b);
      const acertos = acertadas.length;
      const dezenasSorteadas = rodada.dezenas_texto;
      const insert = await env.DB.prepare(`
        INSERT OR IGNORE INTO conferencias (
          jogo_id, concurso, dezenas_jogadas, dezenas_sorteadas,
          dezenas_acertadas, acertos, metodo
        )
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).bind(
        jogo.id,
        rodada.concurso,
        jogo.dezenas_texto || dezenasTexto(dezenasJogo),
        dezenasSorteadas,
        dezenasTexto(acertadas),
        acertos,
        jogo.metodo
      ).run();

      if (insert.meta.changes) {
        novas += 1;
      } else {
        await env.DB.prepare(`
          UPDATE conferencias
          SET dezenas_jogadas = ?,
              dezenas_sorteadas = ?,
              dezenas_acertadas = ?,
              acertos = ?,
              metodo = ?,
              conferido_em = CURRENT_TIMESTAMP
          WHERE jogo_id = ? AND concurso = ?
        `).bind(
          jogo.dezenas_texto || dezenasTexto(dezenasJogo),
          dezenasSorteadas,
          dezenasTexto(acertadas),
          acertos,
          jogo.metodo,
          jogo.id,
          rodada.concurso
        ).run();
        atualizadas += 1;
      }

      resumo.push({
        jogo_id: jogo.id,
        concurso: rodada.concurso,
        dezenas_jogadas: jogo.dezenas_texto || dezenasTexto(dezenasJogo),
        dezenas_sorteadas: dezenasSorteadas,
        dezenas_acertadas: dezenasTexto(acertadas),
        metodo: jogo.metodo,
        acertos
      });
    }
  }

  if (result.results.length) {
    await env.DB.prepare(`
      UPDATE jogos
      SET status = 'conferido', atualizado_em = CURRENT_TIMESTAMP
      WHERE usuario_id = ? AND status IN ('salvo', 'jogado', 'conferido')
    `).bind(user.id).run();
  }
  const descartados = await cleanupExpiredGames(env, user.id);

  return json({
    ok: true,
    rodadas: rodadas.map((rodada) => ({
      concurso: rodada.concurso,
      data: rodada.data,
      dezenas_sorteadas: rodada.dezenas_texto
    })),
    jogos_conferidos: result.results.length,
    conferencias_novas: novas,
    conferencias_atualizadas: atualizadas,
    jogos_descartados: descartados,
    resumo
  });
}

async function salvarConferencia(env, jogo, resultado) {
  const dezenasJogo = JSON.parse(jogo.dezenas);
  const dezenas = new Set(dezenasJogo);
  const resultadoDezenas = Array.isArray(resultado.dezenas)
    ? resultado.dezenas
    : JSON.parse(resultado.dezenas);
  const dezenasSorteadas = resultado.dezenas_texto || dezenasTexto(resultadoDezenas);
  const acertadas = resultadoDezenas.filter((dezena) => dezenas.has(dezena)).sort((a, b) => a - b);
  const acertos = acertadas.length;
  const dezenasJogadas = jogo.dezenas_texto || dezenasTexto(dezenasJogo);
  const dezenasAcertadas = dezenasTexto(acertadas);
  const insert = await env.DB.prepare(`
    INSERT OR IGNORE INTO conferencias (
      jogo_id, concurso, dezenas_jogadas, dezenas_sorteadas,
      dezenas_acertadas, acertos, metodo
    )
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).bind(
    jogo.id,
    resultado.concurso,
    dezenasJogadas,
    dezenasSorteadas,
    dezenasAcertadas,
    acertos,
    jogo.metodo
  ).run();

  if (!insert.meta.changes) {
    await env.DB.prepare(`
      UPDATE conferencias
      SET dezenas_jogadas = ?,
          dezenas_sorteadas = ?,
          dezenas_acertadas = ?,
          acertos = ?,
          metodo = ?,
          conferido_em = CURRENT_TIMESTAMP
      WHERE jogo_id = ? AND concurso = ?
    `).bind(
      dezenasJogadas,
      dezenasSorteadas,
      dezenasAcertadas,
      acertos,
      jogo.metodo,
      jogo.id,
      resultado.concurso
    ).run();
  }

  return {
    nova: Boolean(insert.meta.changes),
    jogo_id: jogo.id,
    concurso: resultado.concurso,
    dezenas_jogadas: dezenasJogadas,
    dezenas_sorteadas: dezenasSorteadas,
    dezenas_acertadas: dezenasAcertadas,
    metodo: jogo.metodo,
    acertos
  };
}

async function conferirPendencias(env, userId = null) {
  await seedInitialResults(env);
  await conferirFechamentos(env, userId);
  const userFilter = userId ? "AND usuario_id = ?" : "";
  const pageSize = 500;
  let lastId = 0;
  let novas = 0;
  let atualizadas = 0;
  let jogosAvaliados = 0;
  const resumo = [];

  while (true) {
    const params = userId ? [userId, lastId, pageSize] : [lastId, pageSize];
    const jogosResult = await env.DB.prepare(`
      SELECT id, usuario_id, concurso, metodo, dezenas, dezenas_texto, manter_salvo, descartar_apos_rodadas
      FROM jogos
      WHERE status IN ('salvo', 'jogado', 'conferido')
        ${userFilter}
        AND id > ?
      ORDER BY id ASC
      LIMIT ?
    `).bind(...params).all();

    if (!jogosResult.results.length) {
      break;
    }

    for (const jogo of jogosResult.results) {
      lastId = Math.max(lastId, jogo.id);
      jogosAvaliados += 1;
      const conferidas = await env.DB.prepare(`
        SELECT COUNT(*) AS total
        FROM conferencias
        WHERE jogo_id = ?
      `).bind(jogo.id).first();
      const limite = jogo.manter_salvo ? 50 : Number(jogo.descartar_apos_rodadas || 2);
      const restantes = Math.max(0, limite - Number(conferidas.total || 0));

      if (!restantes) {
        continue;
      }

      const resultados = await env.DB.prepare(`
        SELECT resultados.concurso, resultados.data_sorteio, resultados.dezenas, resultados.dezenas_texto
        FROM resultados
        LEFT JOIN conferencias
          ON conferencias.jogo_id = ? AND conferencias.concurso = resultados.concurso
        WHERE conferencias.id IS NULL
          AND (? IS NULL OR resultados.concurso >= ?)
        ORDER BY resultados.concurso ASC
        LIMIT ?
      `).bind(jogo.id, jogo.concurso, jogo.concurso, restantes).all();

      for (const resultado of resultados.results) {
        const conferencia = await salvarConferencia(env, jogo, resultado);

        if (conferencia.nova) {
          novas += 1;
        } else {
          atualizadas += 1;
        }

        resumo.push(conferencia);
      }
    }

    if (jogosResult.results.length < pageSize) {
      break;
    }
  }

  if (resumo.length) {
    const ids = [...new Set(resumo.map((item) => item.jogo_id))];
    const placeholders = ids.map(() => "?").join(",");
    await env.DB.prepare(`
      UPDATE jogos
      SET status = 'conferido', atualizado_em = CURRENT_TIMESTAMP
      WHERE id IN (${placeholders})
    `).bind(...ids).run();
  }

  const descartados = await cleanupExpiredGames(env, userId);

  return {
    ok: true,
    jogos_avaliados: jogosAvaliados,
    jogos_conferidos: new Set(resumo.map((item) => item.jogo_id)).size,
    conferencias_novas: novas,
    conferencias_atualizadas: atualizadas,
    jogos_descartados: descartados,
    resumo
  };
}

async function conferirResultadoParaJogos(env, resultado) {
  await conferirFechamentos(env, null, resultado.concurso);
  const jogos = await env.DB.prepare(`
    SELECT jogos.id, jogos.metodo, jogos.dezenas, jogos.dezenas_texto
    FROM jogos
    LEFT JOIN conferencias
      ON conferencias.jogo_id = jogos.id AND conferencias.concurso = ?
    WHERE jogos.status IN ('salvo', 'jogado', 'conferido')
      AND conferencias.id IS NULL
      AND (jogos.concurso IS NULL OR jogos.concurso <= ?)
  `).bind(resultado.concurso, resultado.concurso).all();
  let conferidos = 0;

  for (const jogo of jogos.results) {
    await salvarConferencia(env, jogo, resultado);
    conferidos += 1;
  }

  if (conferidos) {
    await env.DB.prepare(`
      UPDATE jogos
      SET status = 'conferido', atualizado_em = CURRENT_TIMESTAMP
      WHERE status IN ('salvo', 'jogado', 'conferido')
        AND (concurso IS NULL OR concurso <= ?)
    `).bind(resultado.concurso).run();
    await cleanupExpiredGames(env);
  }

  return conferidos;
}

async function runAutoCycle(env) {
  const started = await env.DB.prepare(
    "INSERT INTO execucoes_ciclo (status) VALUES ('rodando')"
  ).run();
  const cycleId = started.meta.last_row_id;

  try {
  const sessoesExpiradas = await cleanupExpiredSessions(env);
  const latest = await latestResult(env);
  let nextToFetch = latest ? latest.concurso + 1 : 1;
  const novos = [];
  let conferencias = 0;

  for (let attempts = 0; attempts < 5; attempts += 1) {
    const resultado = await fetchConcurso(nextToFetch);

    if (!resultado) {
      break;
    }

    const inserted = await insertResult(env, resultado);

    if (inserted) {
      novos.push(resultado);
      conferencias += await conferirResultadoParaJogos(env, resultado);
    }

    nextToFetch += 1;
  }

  const currentLatest = await latestResult(env);
  const proximoConcurso = currentLatest ? currentLatest.concurso + 1 : 1;
  const pendentes = await conferirPendencias(env);
  conferencias += pendentes.conferencias_novas + pendentes.conferencias_atualizadas;
  const laboratorioSync = await sincronizarLaboratorios(env, proximoConcurso);
  const laboratoriosConferidos = laboratorioSync.conferidos;
  const jogosGerados = await generateNextContestGames(env, proximoConcurso);
  const laboratorioProximo = laboratorioSync.proximo;

  const payload = {
    ok: true,
    novos_concursos: novos.map((resultado) => resultado.concurso),
    conferencias,
    jogos_descartados: pendentes.jogos_descartados,
    sessoes_expiradas: sessoesExpiradas,
    proximo_concurso: proximoConcurso,
    jogos_gerados: jogosGerados.length,
    laboratorios_conferidos: laboratoriosConferidos,
    laboratorio_proximo: {
      concurso: laboratorioProximo.concurso,
      quantidade: laboratorioProximo.quantidade,
      status: laboratorioProximo.status
    }
  };

  await env.DB.prepare(`
    UPDATE execucoes_ciclo
    SET finalizado_em = CURRENT_TIMESTAMP,
        status = 'ok',
        novos_concursos = ?,
        conferencias = ?,
        jogos_descartados = ?,
        sessoes_expiradas = ?,
        proximo_concurso = ?,
        jogos_gerados = ?
    WHERE id = ?
  `).bind(
    JSON.stringify(payload.novos_concursos),
    payload.conferencias,
    payload.jogos_descartados,
    payload.sessoes_expiradas,
    payload.proximo_concurso,
    payload.jogos_gerados,
    cycleId
  ).run();

  return payload;
  } catch (err) {
    await env.DB.prepare(`
      UPDATE execucoes_ciclo
      SET finalizado_em = CURRENT_TIMESTAMP,
          status = 'erro',
          erro = ?
      WHERE id = ?
    `).bind(String(err.stack || err.message || err), cycleId).run();
    throw err;
  }
}

async function systemStatus(env) {
  const latest = await latestResult(env);
  const proximoConcurso = latest ? latest.concurso + 1 : 1;
  const laboratorioSync = await sincronizarLaboratorios(env, proximoConcurso);
  await generateNextContestGames(env, proximoConcurso);
  const laboratorio = laboratorioSync.proximo;
  const stats = await resultStats(env, 50);
  const frequencia = await numberStats(env);
  const inicio = await inicioStats(env);
  const ultimoCiclo = await latestCycle(env);
  const laboratorioConferido = await latestLaboratorioConferido(env);
  const labsRecentes = await laboratoriosConferidosRecentes(env, 12);
  const laboratorioAcumulado = aggregateLaboratorios(labsRecentes);
  const laboratorioSemana = await laboratorioSemanal(env);
  const semanaJanelaAtual = semanaJanela();
  const generated = await env.DB.prepare(`
    SELECT concurso, metodo, dezenas, dezenas_texto, soma, pares, impares
    FROM jogos_sistema
    WHERE concurso = ?
    ORDER BY metodo
  `).bind(proximoConcurso).all();
  return json({
    ok: true,
    total_concursos: stats.total_concursos,
    ultimo_resultado: latest,
    proximo_concurso: proximoConcurso,
    resultados_recentes: stats.resultados_recentes,
    frequencia_dezenas: frequencia,
    inicio_dezena: inicio,
    ultimo_ciclo: ultimoCiclo,
    laboratorio,
    laboratorio_ultimo_conferido: laboratorioConferido,
    laboratorio_acumulado: laboratorioAcumulado,
    laboratorio_historico: labsRecentes,
    laboratorio_semana_atual: laboratorioSemana.atual,
    laboratorio_semana_historico: laboratorioSemana.historico,
    semana_janela: semanaJanelaAtual,
    jogos_gerados: generated.results.map((jogo) => ({
      ...jogo,
      dezenas: JSON.parse(jogo.dezenas)
    })),
    jogos_conferidor: []
  });
}

async function handleApi(request, env, url) {
  const method = request.method;
  const path = url.pathname;

  if (method === "OPTIONS") {
    return new Response(null, { status: 204 });
  }

  if (path === "/api/health") {
    return json({ ok: true, service: "lotofacil" });
  }

  if (path === "/api/sistema/status" && method === "GET") {
    return systemStatus(env);
  }

  if (path === "/api/resultados/status" && method === "GET") {
    const stats = await resultStats(env, 50);
    return json({
      ok: true,
      ...stats,
      frequencia_dezenas: await numberStats(env),
      inicio_dezena: await inicioStats(env)
    });
  }

  if (path === "/api/ciclo/status" && method === "GET") {
    return json({ ok: true, ultimo_ciclo: await latestCycle(env) });
  }

  if (path === "/api/laboratorio/status" && method === "GET") {
    return json({
      ok: true,
      laboratorio: await latestLaboratorio(env),
      laboratorio_ultimo_conferido: await latestLaboratorioConferido(env),
      auditoria_ultimos_5: summarizeRecentAudits(await laboratoriosConferidosRecentes(env, 5))
    });
  }

  if (path === "/api/auth/register" && method === "POST") {
    return register(request, env);
  }

  if (path === "/api/auth/login" && method === "POST") {
    return login(request, env);
  }

  const user = await requireUser(request, env);

  if (!user) {
    return error("Acesso nao autorizado.", 401);
  }

  if (path === "/api/auth/logout" && method === "POST") {
    return logout(request, env);
  }

  if (path === "/api/me" && method === "GET") {
    return json({ ok: true, user });
  }

  if (path === "/api/ciclo/rodar" && method === "POST") {
    return json(await runAutoCycle(env));
  }

  if (path === "/api/laboratorio/rodar" && method === "POST") {
    return rodarLaboratorio(request, env);
  }

  if (path === "/api/jogos" && method === "GET") {
    return listJogos(user, env);
  }

  if (path === "/api/jogos" && method === "POST") {
    return createJogo(request, user, env);
  }

  if (path === "/api/fechamentos" && method === "GET") {
    return listFechamentos(user, env);
  }

  if (path === "/api/fechamentos" && method === "POST") {
    return createFechamento(request, user, env);
  }

  if (path === "/api/jogos/conferir-duas-rodadas" && method === "POST") {
    return conferirDuasRodadas(user, env);
  }

  if (path === "/api/jogos/conferir-pendentes" && method === "POST") {
    return json(await conferirPendencias(env, user.id));
  }

  const jogoMatch = path.match(/^\/api\/jogos\/(\d+)$/);

  if (jogoMatch && method === "PATCH") {
    return updateJogo(request, user, env, Number(jogoMatch[1]));
  }

  if (jogoMatch && method === "DELETE") {
    return deleteJogo(user, env, Number(jogoMatch[1]));
  }

  return error("Rota nao encontrada.", 404);
}

function assetRequest(request, url, pathname) {
  const assetUrl = new URL(request.url);
  assetUrl.pathname = pathname;
  assetUrl.search = url.search;

  return new Request(assetUrl.toString(), {
    method: "GET",
    headers: request.headers
  });
}

const PANEL_ROUTES = {
  "/": "/index.html",
  "/index": "/index.html",
  "/painel": "/painel_jogos_v2.html",
  "/painel.html": "/painel_jogos_v2.html",
  "/painel_avancado": "/painel_jogos_v2.html",
  "/painel_avancado.html": "/painel_jogos_v2.html",
  "/painel_jogos": "/painel_jogos_v2.html",
  "/painel_jogos.html": "/painel_jogos_v2.html",
  "/painel_jogos_v2": "/painel_jogos_v2.html",
  "/painel_jogos_v2.html": "/painel_jogos_v2.html",
  "/painel_mobile": "/painel_jogos_v2.html",
  "/painel_mobile.html": "/painel_jogos_v2.html",
  "/painel-educativo": "/painel-educativo.html",
  "/painel-exportacao": "/painel-exportacao.html",
  "/usuario": "/usuario.html"
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    try {
      if (url.pathname.startsWith("/api/")) {
        return await handleApi(request, env, url);
      }

      if (url.pathname === "/") {
        return Response.redirect(new URL("/index", url).toString(), 302);
      }

      if (PANEL_ROUTES[url.pathname]) {
        return env.ASSETS.fetch(assetRequest(request, url, PANEL_ROUTES[url.pathname]));
      }

      return env.ASSETS.fetch(request);
    } catch (err) {
      console.error(err);
      return error("Erro interno do servidor.", 500);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runAutoCycle(env));
  }
};
