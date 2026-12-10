'use strict';
/*
 * lib/voice-text.js - what voice does with a transcript: clean it, and turn
 * it into one of Glasshouse's controls through an LLM's tool call.
 */

// "Hey LG" as Whisper wrote it at the start of a recording on a C3:
// "Hey LG", "Hi LG", "Hayalci".
var WAKE = /^\s*(h[ae]y|hi)\s*[ae]?l\s*(g|ci|cı|ce|ji)\b[\s,.!]*/i;

// Lines Whisper is known to write for silence in Turkish, learnt from
// subtitle credits and video endings.
var INVENTED = [
  /^altyaz[ıi]/i,
  // [iİ]: JavaScript's /i does not fold the dotted capital İ to i.
  /^([iİ]zledi[gğ]iniz i[cç]in )?te[sş]ekk[uü]rler[.!]*$/i,
  /abone ol/i
];

function clean(s) {
  return String(s || '').replace(WAKE, '').trim();
}

function invented(s) {
  var t = String(s || '').trim();
  if (!/[0-9A-Za-zÀ-ÿĞğİıŞş]/.test(t)) return true;
  for (var i = 0; i < INVENTED.length; i++) if (INVENTED[i].test(t)) return true;
  return false;
}

module.exports = {
  clean: clean,
  invented: invented
};
