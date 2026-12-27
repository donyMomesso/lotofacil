const assert = require('assert');
const fs = require('fs');
const html = fs.readFileSync('index.html', 'utf8');
const cockpit = fs.readFileSync('painel_cockpit.html', 'utf8');
const aprendizado = fs.readFileSync('aprendizado.html', 'utf8');
const bridge = fs.readFileSync('worker_python_bridge.js', 'utf8');

// A entrada oficial é o Cockpit, e a governança histórica é acessível por ele.
assert.match(html, /href="\/painel"/, 'entrada do Cockpit ausente');
assert.match(bridge, /['"]\/painel['"]/, 'rota do Cockpit ausente');
assert.match(cockpit, /href="\/aprendizado\.html"/, 'acesso à governança ausente no Cockpit');
assert.match(cockpit, /data-tab="aprend"/, 'aba de aprendizado ausente');
assert.match(cockpit, /Champion\s*×\s*Challenger/i);
assert.match(aprendizado, /Benjamini[–-]Hochberg/i);
assert.match(cockpit, /\/api\/aprendizado\/historico/);
console.log('OK index: Cockpit e acesso à governança histórica presentes.');
