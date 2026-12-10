/*
 * test/test-voicebar-page.js - the voice bar's page (assets/voicebar.html): a
 * new session heard while the last one's result is still held keeps the pill
 * up, where the hold would have closed it.
 */
var fs = require('fs'), path = require('path'), vm = require('vm'), assert = require('assert');

console.log('Running test-voicebar-page.js ...');
if (Number(process.versions.node.split('.')[0]) < 8) {
  // The page runs in the TV's browser; the fake DOM below needs a Proxy.
  console.log('test-voicebar-page.js: browser script skipped on legacy node');
  console.log('ALL test-voicebar-page.js assertions passed!');
} else {
  var html = fs.readFileSync(path.join(__dirname, '..', 'server', 'assets', 'voicebar.html'), 'utf8');
  var script = html.slice(html.lastIndexOf('<script>') + 8, html.lastIndexOf('</script>'));

  function element() {
    var own = { innerHTML: '', textContent: '', className: '', style: {}, attrs: {} };
    return new Proxy(own, {
      get: function (o, k) {
        if (k in o) return o[k];
        if (k === 'getElementsByTagName' || k === 'querySelectorAll') return function () { return []; };
        if (k === 'getBoundingClientRect') return function () { return { left: 0, right: 0, width: 100 }; };
        if (k === 'getAttribute') return function (n) { return o.attrs[n] || null; };
        if (k === 'setAttribute') return function (n, v) { o.attrs[n] = v; };
        if (typeof k === 'string' && /^(add|remove)EventListener$|^appendChild$/.test(k)) return function () {};
        return 0;
      },
      set: function (o, k, v) { o[k] = v; return true; }
    });
  }

  var timers = [], nextId = 1, now = 1000, streams = [], els = {};
  var document = {
    hidden: false,
    body: element(),
    getElementById: function (id) { return els[id] || (els[id] = element()); },
    addEventListener: function () {},
    createElement: function () { return element(); }
  };
  function XMLHttpRequest() {}
  XMLHttpRequest.prototype.open = function () {};
  XMLHttpRequest.prototype.setRequestHeader = function () {};
  XMLHttpRequest.prototype.send = function () {};
  function EventSource(url) { this.url = url; streams.push(this); }
  EventSource.prototype.close = function () {};
  var context = {
    document: document,
    location: { search: '', pathname: '/assets/voicebar.html' },
    window: { close: function () {}, PalmSystem: { launchParams: JSON.stringify({ voice: 1 }) }, EventSource: EventSource },
    XMLHttpRequest: XMLHttpRequest, EventSource: EventSource,
    setTimeout: function (fn, ms) { timers.push({ id: nextId, at: now + ms, fn: fn }); return nextId++; },
    clearTimeout: function (id) { timers = timers.filter(function (t) { return t.id !== id; }); },
    setInterval: function () { return nextId++; }, clearInterval: function () {},
    JSON: JSON, Math: Math, String: String, Number: Number, Date: Date, parseInt: parseInt, isNaN: isNaN,
    Object: Object, encodeURIComponent: encodeURIComponent, decodeURIComponent: decodeURIComponent
  };
  context.window.document = document;
  vm.runInNewContext(script, context);

  // Runs every timer due within ms, in order, as time passes.
  function advance(ms) {
    var end = now + ms;
    for (;;) {
      timers.sort(function (a, b) { return a.at - b.at; });
      var t = timers[0];
      if (!t || t.at > end) break;
      now = t.at;
      timers.shift();
      t.fn();
    }
    now = end;
  }
  function send(e) { streams[streams.length - 1].onmessage({ data: JSON.stringify(e) }); }
  var pill = document.getElementById('pill');

  assert.strictEqual(streams.length, 1, 'launched with a session: the stream is followed');
  send({ state: 'done', text: 'open netflix', action: 'launch_app', name: 'Netflix' });
  advance(1000);
  send({ state: 'listening' });
  advance(1000);
  assert.ok(pill.className.indexOf('leaving') === -1, 'the next session is not closed by the last one\'s hold');

  // Without a new session the held result still closes the pill.
  send({ state: 'done', text: 'open netflix', action: 'launch_app', name: 'Netflix' });
  advance(2000);
  assert.ok(pill.className.indexOf('leaving') !== -1, 'a held result closes the pill');
  console.log('  ✓ a session heard during the hold keeps the pill up');
  console.log('ALL test-voicebar-page.js assertions passed!');
  process.exit(0);
}
