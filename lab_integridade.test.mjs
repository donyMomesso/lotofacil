import test from "node:test";
import assert from "node:assert/strict";
import { createLabAudit, normalizeDraw, summarizeRecentAudits } from "./lab_integridade.mjs";
const target = Array.from({length: 15}, (_, i) => i + 1);
const other = [...target.slice(0, 14), 16];
const third = [...target.slice(0, 13), 16, 17];
const options = {concurso: 2, seed: 123, quantidade: 4, history: [{concurso: 1, dezenas: third}], sorteadas: target};
async function sample() {
  const a = createLabAudit(options);
  assert.equal(a.record(target, "a").length, 15);
  assert.equal(a.record(target.slice().reverse(), "b").length, 15);
  assert.equal(a.record(other, "a", true).length, 14);
  assert.equal(a.record(third, "b").length, 13);
  return a.finish();
}
test("histogramas, duplicadas entre estratégias e referência teórica", async () => {
  const r = await sample();
  assert.equal(r.quantidade_processada, 4);
  assert.equal(r.quantidade_unica, 3);
  assert.equal(r.duplicadas, 1);
  assert.equal(r.fallbacks, 1);
  assert.equal(r.histograma_todas[15], 2);
  assert.equal(r.histograma_unicas[15], 1);
  assert.equal(r.histograma_unicas[14], 1);
  assert.equal(r.histograma_unicas[13], 1);
  assert.equal(r.referencia_sorteio_uniforme.esperados_14_exatos, 450/3268760);
  assert.equal(r.amostra_pre_registrada, false);
  assert.equal(r.por_estrategia.a.fallbacks, 1);
});
test("hash reproduzível", async () => assert.deepEqual(await sample(), await sample()));
test("normalização e rejeição de entradas inválidas", () => {
  assert.deepEqual(normalizeDraw(target.map(n=>String(n).padStart(2,"0"))), target);
  assert.throws(()=>normalizeDraw([...target.slice(0,14),14]));
  assert.throws(()=>normalizeDraw([...target.slice(0,14),26]));
  assert.throws(()=>normalizeDraw([...target.slice(0,14),true]));
  assert.throws(()=>createLabAudit({...options, history:[{concurso:2,dezenas:target}]}));
});
test("não aceita auditoria incompleta", async () => {
  const a = createLabAudit(options);
  a.record(target, "a");
  await assert.rejects(a.finish(), /incompleta/);
});
test("janela de cinco indica registros antigos sem auditoria", async () => {
  const a = await sample();
  const r = summarizeRecentAudits([{concurso:2,resumo:{auditoria:a}},{concurso:1,resumo:{}}]);
  assert.equal(r.quantidade_auditada,1);
  assert.equal(r.rodadas[1].auditoria,null);
  assert.equal(r.rodadas[0].auditoria.acertos_14_unicos,1);
});
