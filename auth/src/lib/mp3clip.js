// Corta un tramo de un MP3 sin recodificar: lee el archivo en streaming, recorre las cabeceras de
// los frames (~26 ms cada uno) para saber en qué segundo cae cada uno y se queda solo con los del
// tramo pedido. Funciona con MP3 de bitrate fijo y variable. Deja de descargar al llegar al final del
// tramo, así que nunca baja el archivo entero salvo que el tramo acabe al final de la canción.

const BITRATES = {
  // [versión MPEG 1 | 2 y 2.5][capa 1-3] → kbps por índice
  V1: { 1: [0,32,64,96,128,160,192,224,256,288,320,352,384,416,448],
        2: [0,32,48,56,64,80,96,112,128,160,192,224,256,320,384],
        3: [0,32,40,48,56,64,80,96,112,128,160,192,224,256,320] },
  V2: { 1: [0,32,48,56,64,80,96,112,128,144,160,176,192,224,256],
        2: [0,8,16,24,32,40,48,56,64,80,96,112,128,144,160],
        3: [0,8,16,24,32,40,48,56,64,80,96,112,128,144,160] },
};
const SAMPLE_RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

// Cabecera de frame en buf[p..p+3] → { len, secs, key } o null si no es una cabecera válida
function parseHeader(buf, p) {
  if (buf[p] !== 0xFF || (buf[p + 1] & 0xE0) !== 0xE0) return null;
  const ver   = (buf[p + 1] >> 3) & 3;   // 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5, 1 = reservado
  const layer = 4 - ((buf[p + 1] >> 1) & 3); // 1-3 (4 = reservado)
  const brIdx = buf[p + 2] >> 4;
  const srIdx = (buf[p + 2] >> 2) & 3;
  const pad   = (buf[p + 2] >> 1) & 1;
  if (ver === 1 || layer === 4 || brIdx === 0 || brIdx === 15 || srIdx === 3) return null;
  const br = BITRATES[ver === 3 ? 'V1' : 'V2'][layer][brIdx] * 1000;
  const sr = SAMPLE_RATES[ver][srIdx];
  let len, samples;
  if (layer === 1)      { len = (Math.floor(12 * br / sr) + pad) * 4; samples = 384; }
  else if (layer === 2) { len = Math.floor(144 * br / sr) + pad;      samples = 1152; }
  else                  { len = Math.floor((ver === 3 ? 144 : 72) * br / sr) + pad; samples = ver === 3 ? 1152 : 576; }
  // Versión, capa y frecuencia no cambian dentro de un archivo: sirven para descartar falsas cabeceras
  return { len, secs: samples / sr, key: (ver << 4) | (layer << 2) | srIdx };
}

// Devuelve { bytes: Uint8Array, clipStart }: clipStart es el segundo de la canción en el que empieza
// el primer frame del tramo (cae como mucho un frame antes de `fromSecs`).
// Lanza error si no es un MP3 o el tramo queda fuera de la canción.
export async function cutMp3(response, fromSecs, toSecs) {
  const reader = response.body.getReader();
  let pending = new Uint8Array(0);   // bytes leídos aún sin procesar (como mucho un frame incompleto)
  let skip    = 0;                   // bytes de la etiqueta ID3v2 que quedan por saltar
  let first   = true;
  let time    = 0;                   // segundo en el que empieza el frame actual
  let clipStart = null;
  let streamKey = null;
  let lost = 0;                      // bytes descartados buscando sincronía
  const out = [];
  let outLen = 0;
  let done = false;

  try {
    while (!done) {
      const { value, done: eof } = await reader.read();
      if (eof) break;
      let chunk = value;
      if (skip) {
        const n = Math.min(skip, chunk.length);
        skip -= n; chunk = chunk.subarray(n);
        if (!chunk.length) continue;
      }
      const buf = pending.length ? concat(pending, chunk) : chunk;
      let p = 0;

      if (first) {
        if (buf.length < 10) { pending = buf.slice(); continue; }
        first = false;
        // Un MP4/M4A con extensión .mp3 ("ftyp" en el byte 4): suena en el navegador, pero no se puede cortar
        if (buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) throw new Error('is_mp4');
        // Etiqueta ID3v2 ("ID3" + tamaño en 4 bytes de 7 bits): se salta, puede llevar la carátula
        if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) {
          const size = 10 + ((buf[6] & 0x7F) << 21 | (buf[7] & 0x7F) << 14 | (buf[8] & 0x7F) << 7 | (buf[9] & 0x7F)) + (buf[5] & 0x10 ? 10 : 0);
          if (size > buf.length) { skip = size - buf.length; pending = new Uint8Array(0); continue; }
          p = size;
        }
      }

      while (p + 4 <= buf.length) {
        const h = parseHeader(buf, p);
        if (!h || (streamKey !== null && h.key !== streamKey)) {
          p++; lost++;
          if (lost > 512 * 1024) throw new Error('not_mp3');
          continue;
        }
        if (p + h.len > buf.length) break;           // frame incompleto: esperar al siguiente trozo
        // Antes de fijar el formato del archivo, la cabecera tiene que ir seguida de otra igual: tras la
        // etiqueta ID3 puede haber basura que parece una cabecera por casualidad
        if (streamKey === null) {
          if (p + h.len + 4 > buf.length) break;
          const next = parseHeader(buf, p + h.len);
          if (!next || next.key !== h.key) { p++; lost++; continue; }
        }
        // El primer frame suele ser la cabecera Xing/Info/VBRI con la duración del archivo entero:
        // se descarta para que el navegador calcule la duración del tramo y no la de la canción
        if (streamKey === null && isInfoFrame(buf, p, h.len)) { streamKey = h.key; p += h.len; continue; }
        streamKey ??= h.key;
        if (time + h.secs > fromSecs && time < toSecs) {
          clipStart ??= time;
          out.push(buf.slice(p, p + h.len));
          outLen += h.len;
        }
        time += h.secs;
        p += h.len;
        if (time >= toSecs) { done = true; break; }
      }
      pending = buf.slice(p);
    }
  } finally {
    reader.cancel().catch(() => {});
  }

  if (streamKey === null) throw new Error('not_mp3');
  if (clipStart === null || outLen === 0) throw new Error('clip_out_of_range');
  return { bytes: concat(...out), clipStart };
}

function isInfoFrame(buf, p, len) {
  const end = Math.min(p + Math.min(len, 64), buf.length - 3);
  for (let i = p + 4; i < end; i++) {
    const tag = String.fromCharCode(buf[i], buf[i + 1], buf[i + 2], buf[i + 3]);
    if (tag === 'Xing' || tag === 'Info' || tag === 'VBRI') return true;
  }
  return false;
}

function concat(...parts) {
  const total = parts.reduce((s, a) => s + a.length, 0);
  const res = new Uint8Array(total);
  let o = 0;
  for (const a of parts) { res.set(a, o); o += a.length; }
  return res;
}
