'use strict';
const { TOOLS } = require('./lib');

const MAX_LINE = 10 * 1024 * 1024;
const TAIL = 8000;
const TEXT_ANSWER = 600;

function parseEvent(line) {
  try {
    const value = JSON.parse(line);
    return value && typeof value === 'object' ? value : null;
  } catch { return null; }
}

// Turns what a CLI prints into readable text for the log, and collects its final answer and numbers.
// "tail" is the end of what the CLI itself said outside its events.
function createOutput(tool, write) {
  const { event } = TOOLS[tool];
  const summary = { text: '', error: null, sessionId: null, tokens: null, costUsd: null, model: null };
  let sawEvents = false;
  const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  let tail = '';
  let plain = '';
  let line = '';
  let tooLong = false;

  const show = text => {
    write(text);
    tail = (tail + text).slice(-TAIL);
  };

  function endLine() {
    const text = line.replace(/\r$/, '');
    line = '';
    if (tooLong) {
      tooLong = false;
      return show('[A line was too long and was left out]\n');
    }
    const value = parseEvent(text);
    if (value) {
      sawEvents = true;
      // Not part of the tail: words of the agent must not be read as a message of the CLI.
      try { write(event(value, summary)); } catch { /* an event with an unknown shape */ }
      summary.firstUsage ||= summary.usage;
    } else if (text.startsWith('{"')) write(`${text}\n`); // half an event
    else show(`${text}\n`);
  }

  function pushEvents(text) {
    text.split('\n').forEach((part, i) => {
      if (i > 0) endLine();
      if (line.length + part.length > MAX_LINE) tooLong = true;
      line = tooLong ? '' : line + part;
    });
  }

  return {
    usage: () => summary.usage || null,
    usedTool: () => Boolean(summary.usedTool),
    // Where the limits stood when the run began.
    firstUsage: () => summary.firstUsage || null,
    push(chunk, stream) {
      const text = decoders[stream].decode(chunk, { stream: true });
      if (stream === 'stdout' && event) return pushEvents(text);
      if (stream === 'stdout') plain = (plain + text).slice(-TEXT_ANSWER);
      if (text) show(text);
    },
    end() {
      if (line || tooLong) endLine();
      const { finished, usage, firstUsage, usedTool, ...result } = summary;
      // Exit code 0 alone does not prove that the work is done.
      if (sawEvents && !finished) result.error ||= 'The CLI stopped before it finished.';
      const text = event ? result.text : plain.replace(/^[\udc00-\udfff]/, '').trim();
      return { ...result, text, tail, answered: Boolean(finished || text) };
    }
  };
}

module.exports = { createOutput };
