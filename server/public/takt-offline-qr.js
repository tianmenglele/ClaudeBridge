/* TAKT offline QR — byte mode, ECC M, versions 1–3 (enough for LAN/Tailscale URLs). Zero CDN. */
(function (global) {
  'use strict';

  var EXP = new Array(512);
  var LOG = new Array(256);
  (function () {
    var x = 1;
    for (var i = 0; i < 255; i++) {
      EXP[i] = x;
      LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (var j = 255; j < 512; j++) EXP[j] = EXP[j - 255];
  })();

  function gmul(a, b) {
    return a && b ? EXP[(LOG[a] + LOG[b]) % 255] : 0;
  }

  function rsGenerator(ecLen) {
    var g = [1];
    for (var i = 0; i < ecLen; i++) {
      var ng = new Array(g.length + 1);
      for (var k = 0; k < ng.length; k++) ng[k] = 0;
      for (var j = 0; j < g.length; j++) {
        ng[j] ^= g[j];
        ng[j + 1] ^= gmul(g[j], EXP[i]);
      }
      g = ng;
    }
    return g;
  }

  function rsEncode(data, ecLen) {
    var gen = rsGenerator(ecLen);
    var res = data.slice();
    for (var i = 0; i < ecLen; i++) res.push(0);
    for (var i = 0; i < data.length; i++) {
      var coef = res[i];
      if (!coef) continue;
      for (var j = 0; j < gen.length; j++) res[i + j] ^= gmul(gen[j], coef);
    }
    return res.slice(data.length);
  }

  // Version → [dataCodewords, ecCodewords] for ECC-M single block (v1–3)
  var CAP = [
    null,
    [16, 10],
    [28, 16],
    [44, 26],
  ];

  function toUtf8Bytes(str) {
    var out = [];
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
      else {
        out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
      }
    }
    return out;
  }

  function chooseVersion(byteLen) {
    for (var v = 1; v <= 3; v++) {
      var needBits = 4 + 8 + byteLen * 8 + 4;
      if (CAP[v][0] * 8 >= needBits) return v;
    }
    return 3;
  }

  function buildCodewords(text, ver) {
    var bytes = toUtf8Bytes(text);
    if (bytes.length > 40) bytes = bytes.slice(0, 40);
    var bits = [];
    function put(val, len) {
      for (var i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
    }
    put(0x4, 4);
    put(bytes.length, 8);
    for (var i = 0; i < bytes.length; i++) put(bytes[i], 8);
    var maxBits = CAP[ver][0] * 8;
    put(0, Math.min(4, maxBits - bits.length));
    while (bits.length % 8) bits.push(0);
    var cw = [];
    for (var i = 0; i < bits.length; i += 8) {
      var b = 0;
      for (var j = 0; j < 8; j++) b = (b << 1) | (bits[i + j] || 0);
      cw.push(b);
    }
    var pad = [0xec, 0x11];
    var p = 0;
    while (cw.length < CAP[ver][0]) cw.push(pad[p++ % 2]);
    cw = cw.slice(0, CAP[ver][0]);
    return cw.concat(rsEncode(cw, CAP[ver][1]));
  }

  function makeMatrix(ver) {
    var size = ver * 4 + 17;
    var m = [];
    var r = [];
    for (var y = 0; y < size; y++) {
      m[y] = [];
      r[y] = [];
      for (var x = 0; x < size; x++) {
        m[y][x] = 0;
        r[y][x] = false;
      }
    }
    return { m: m, r: r, size: size };
  }

  function set(mat, x, y, v, reserve) {
    if (x < 0 || y < 0 || x >= mat.size || y >= mat.size) return;
    mat.m[y][x] = v ? 1 : 0;
    if (reserve) mat.r[y][x] = true;
  }

  function fillFinder(mat, ox, oy) {
    for (var y = -1; y <= 7; y++) {
      for (var x = -1; x <= 7; x++) {
        var xx = ox + x;
        var yy = oy + y;
        if (xx < 0 || yy < 0 || xx >= mat.size || yy >= mat.size) continue;
        var on =
          x >= 0 && x <= 6 && y >= 0 && y <= 6 &&
          (x === 0 || x === 6 || y === 0 || y === 6 || (x >= 2 && x <= 4 && y >= 2 && y <= 4));
        set(mat, xx, yy, on, true);
      }
    }
  }

  function fillTiming(mat) {
    for (var i = 8; i < mat.size - 8; i++) {
      set(mat, i, 6, i % 2 === 0, true);
      set(mat, 6, i, i % 2 === 0, true);
    }
  }

  function fillAlignmentV2(mat, ver) {
    if (ver < 2) return;
    var c = ver === 2 ? 18 : ver === 3 ? 22 : 0;
    if (!c) return;
    for (var y = -2; y <= 2; y++) {
      for (var x = -2; x <= 2; x++) {
        var on = x === -2 || x === 2 || y === -2 || y === 2 || (x === 0 && y === 0);
        set(mat, c + x, c + y, on, true);
      }
    }
  }

  function reserveFormat(mat) {
    for (var i = 0; i < 9; i++) {
      mat.r[8][i] = true;
      mat.r[i][8] = true;
    }
    for (var i = 0; i < 8; i++) {
      mat.r[8][mat.size - 1 - i] = true;
      mat.r[mat.size - 1 - i][8] = true;
    }
  }

  function placeData(mat, codewords) {
    var bits = [];
    for (var i = 0; i < codewords.length; i++) {
      for (var b = 7; b >= 0; b--) bits.push((codewords[i] >>> b) & 1);
    }
    var idx = 0;
    var size = mat.size;
    var upward = true;
    for (var col = size - 1; col > 0; col -= 2) {
      if (col === 6) col--;
      for (var row = 0; row < size; row++) {
        var y = upward ? size - 1 - row : row;
        for (var dx = 0; dx < 2; dx++) {
          var x = col - dx;
          if (mat.r[y][x]) continue;
          mat.m[y][x] = idx < bits.length ? bits[idx++] : 0;
        }
      }
      upward = !upward;
    }
  }

  function mask0(x, y) { return (x + y) % 2 === 0; }

  function applyMask0(mat) {
    for (var y = 0; y < mat.size; y++) {
      for (var x = 0; x < mat.size; x++) {
        if (mat.r[y][x]) continue;
        if (mask0(x, y)) mat.m[y][x] ^= 1;
      }
    }
  }

  function formatBitsM0() {
    // ECC M (00) + mask 0 (000) → BCH then XOR 0x5412
    return 0x5412;
  }

  function drawFormat(mat) {
    var bits = formatBitsM0();
    var seq = [];
    for (var i = 0; i < 15; i++) seq.push((bits >>> (14 - i)) & 1);
    var a = [[0, 8], [1, 8], [2, 8], [3, 8], [4, 8], [5, 8], [7, 8], [8, 8], [8, 7], [8, 5], [8, 4], [8, 3], [8, 2], [8, 1], [8, 0]];
    // ISO/IEC 18004 copy-2: seq[0..6]=bit14..8 → left-bottom vertical (bottom→up);
    // seq[7..14]=bit7..0 → top-right horizontal (left→right). Coords are [x,y].
    var b = [
      [8, mat.size - 1], [8, mat.size - 2], [8, mat.size - 3], [8, mat.size - 4], [8, mat.size - 5], [8, mat.size - 6], [8, mat.size - 7],
      [mat.size - 8, 8], [mat.size - 7, 8], [mat.size - 6, 8], [mat.size - 5, 8], [mat.size - 4, 8], [mat.size - 3, 8], [mat.size - 2, 8], [mat.size - 1, 8],
    ];
    for (var i = 0; i < 15; i++) {
      set(mat, a[i][0], a[i][1], seq[i], true);
      set(mat, b[i][0], b[i][1], seq[i], true);
    }
    set(mat, 8, mat.size - 8, 1, true);
  }

  function encodeMatrix(text) {
    var bytes = toUtf8Bytes(String(text || ''));
    var ver = chooseVersion(bytes.length);
    var codewords = buildCodewords(String(text || ''), ver);
    var mat = makeMatrix(ver);
    fillFinder(mat, 0, 0);
    fillFinder(mat, mat.size - 7, 0);
    fillFinder(mat, 0, mat.size - 7);
    fillTiming(mat);
    fillAlignmentV2(mat, ver);
    reserveFormat(mat);
    placeData(mat, codewords);
    applyMask0(mat);
    drawFormat(mat);
    return mat.m;
  }

  function drawQr(canvas, text) {
    if (!canvas || !text) return false;
    try {
      var matrix = encodeMatrix(String(text));
      var n = matrix.length;
      var ctx = canvas.getContext('2d');
      // Standard 4-module quiet zone on each side → (n + 8) modules total.
      var scale = Math.max(1, Math.floor(Math.min(canvas.width, canvas.height) / (n + 8)));
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = '#000000';
      var ox = Math.floor((canvas.width - n * scale) / 2);
      var oy = Math.floor((canvas.height - n * scale) / 2);
      for (var y = 0; y < n; y++) {
        for (var x = 0; x < n; x++) {
          if (matrix[y][x]) ctx.fillRect(ox + x * scale, oy + y * scale, scale, scale);
        }
      }
      return true;
    } catch (e) {
      return false;
    }
  }

  global.taktEncodeQrMatrix = encodeMatrix;
  global.taktDrawQr = drawQr;
})(typeof window !== 'undefined' ? window : globalThis);
