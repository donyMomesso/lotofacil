// Auditoria descritiva da amostra efetivamente reconstruída. Não altera a geração.
export const AUDIT_VERSION = "lab-integridade-v1";
const TOTAL = 3268760;

export function normalizeDraw(values) {
  if (!Array.isArray(values) || values.length !== 15) {
    throw new Error("Auditoria: são necessárias 15 dezenas");
  }
  const numbers = values.map(value => {
    if (typeof value !== "number" && !(typeof value === "string" && /^\d{1,2}$/.test(value))) {
      throw new Error("Auditoria: dezena inválida");
    }
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1 || n > 25) throw new Error("Auditoria: dezena fora de 1–25");
    return n;
  });
  if (new Set(numbers).size !== 15) throw new Error("Auditoria: dezenas repetidas");
  return numbers.sort((a, b) => a - b);
}

function mask(numbers) {
  return numbers.reduce((value, n) => value | (1 << (n - 1)), 0);
}

function histogram() {
  return Object.fromEntries(Array.from({ length: 16 }, (_, i) => [i, 0]));
}

async function hash(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

export function createLabAudit({ concurso, seed, quantidade, history, sorteadas }) {
  const target = normalizeDraw(sorteadas);
  if (!Number.isSafeInteger(quantidade) || quantidade < 1 || quantidade > 20000) {
    throw new Error("Auditoria: quantidade inválida");
  }
  const targetSet = new Set(target);
  const canonicalHistory = history.map(row => {
    if (!Number.isSafeInteger(Number(row.concurso)) || Number(row.concurso) >= Number(concurso)) {
      throw new Error("Auditoria: histórico contém concurso inválido ou futuro");
    }
    return [Number(row.concurso), mask(normalizeDraw(row.dezenas))];
  });
  const unique = new Set();
  const all = histogram();
  const distinct = histogram();
  const sequence = [];
  const strategies = new Map();
  let fallbacks = 0;

  return {
    record(dezenas, strategy, fallback = false) {
      const normalized = normalizeDraw(dezenas);
      const key = mask(normalized);
      const acertadas = normalized.filter(n => targetSet.has(n));
      const hits = acertadas.length;
      all[hits]++;
      sequence.push([strategy, key, Boolean(fallback)]);
      if (fallback) fallbacks++;
      if (!unique.has(key)) {
        unique.add(key);
        distinct[hits]++;
      }
      const current = strategies.get(strategy) || { tentativas: 0, unicas: new Set(), fallbacks: 0 };
      current.tentativas++;
      current.unicas.add(key);
      if (fallback) current.fallbacks++;
      strategies.set(strategy, current);
      return acertadas;
    },
    async finish() {
      if (sequence.length !== quantidade) throw new Error("Auditoria: conferência incompleta");
      const count = unique.size;
      return {
        versao: AUDIT_VERSION,
        modo: "reconstrucao_pos_resultado",
        amostra_pre_registrada: false,
        quantidade_processada: sequence.length,
        quantidade_unica: count,
        duplicadas: sequence.length - count,
        taxa_duplicadas: (sequence.length - count) / sequence.length,
        fallbacks,
        histograma_todas: all,
        histograma_unicas: distinct,
        referencia_sorteio_uniforme: {
          universo: TOTAL,
          media_acertos: 9,
          esperados_14_exatos: count * 150 / TOTAL,
          esperados_15_exatos: count / TOTAL,
          unidade: "contagem esperada entre combinações únicas; não é probabilidade de pelo menos um acerto"
        },
        por_estrategia: Object.fromEntries([...strategies].map(([key, s]) => [key, {
          quantidade: s.tentativas, unicas: s.unicas.size, duplicadas: s.tentativas - s.unicas.size, fallbacks: s.fallbacks
        }])),
        historico_quantidade: canonicalHistory.length,
        historico_sha256: await hash(canonicalHistory),
        amostra_sha256: await hash([AUDIT_VERSION, concurso, seed, quantidade, sequence]),
        resultado_sha256: await hash([concurso, mask(target)])
      };
    }
  };
}

// Considera as cinco últimas execuções concluídas, sem tratar ausência de auditoria como zero.
export function summarizeRecentAudits(labs) {
  const rounds = labs.slice(0, 5).map(lab => {
    const a = lab.resumo?.auditoria;
    return { concurso: lab.concurso, auditado: a?.versao === AUDIT_VERSION,
      auditoria: a?.versao === AUDIT_VERSION ? {
        processadas: a.quantidade_processada, unicas: a.quantidade_unica,
        duplicadas: a.duplicadas, fallbacks: a.fallbacks,
        acertos_14_unicos: a.histograma_unicas[14],
        acertos_15_unicos: a.histograma_unicas[15]
      } : null };
  });
  return { janela: 5, quantidade_conferida: rounds.length,
    quantidade_auditada: rounds.filter(r => r.auditado).length, rodadas: rounds };
}
