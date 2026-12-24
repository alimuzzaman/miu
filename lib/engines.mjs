// The models a run can use, and the engine (the local CLI) that runs each.
// Every engine runs on the subscription its CLI is signed in with on this box,
// never an API key:
//   claude  the Claude Code CLI, through the Agent SDK (lib/agent.mjs)
//   codex   the Codex CLI, `codex exec` (lib/codex.mjs)
// Adding an engine means a runner next to those two and its families in
// lib/models.mjs, which also finds each engine's current models.
import { buildModels, readCatalog } from './models.mjs';

// One array for the life of the process: reloadModels() refills it in place.
export const MODELS = buildModels(readCatalog());
export function reloadModels(catalog = readCatalog()) { MODELS.splice(0, MODELS.length, ...buildModels(catalog)); }

// The model an id means now: "claude-opus-latest" is the newest Opus; any
// other id is itself.
export const resolveModel = (id) => MODELS.find((m) => m.id === id)?.of ?? id;

// turns: the share of the depth's turn budget a run gets. Codex takes one
// small step per tool call where Claude does several in a turn (a Pro run
// spent 112 of its 150 steps on single wp commands in under nine minutes), so
// it gets twice the steps; the time limit is the same for both.
export const ENGINES = {
  claude: { label: 'Claude', switchable: true, turns: 1 },
  // codex exec cannot change the model of a session that is running.
  codex: { label: 'Codex', switchable: false, turns: 2 },
};

// How hard the model thinks on each step. Both engines take the same levels
// (Claude's effort, Codex's model_reasoning_effort). More effort finds more and
// costs more time and plan usage. "default" leaves each engine's own default:
// Claude decides per model, Codex runs at medium.
export const EFFORTS = [
  { id: 'auto', label: 'Auto' },
  { id: 'default', label: 'Default' },
  { id: 'low', label: 'Low' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High' },
  { id: 'xhigh', label: 'Extra high' },
  { id: 'max', label: 'Max' },
];

// The engine of a model id; ids not in the list go by their prefix, so a run
// asked for with --model gpt-… still reaches Codex.
export function engineOf(model) {
  const known = MODELS.find((m) => m.id === model);
  if (known) return known.engine;
  return /^(gpt-|o\d|codex)/.test(String(model)) ? 'codex' : 'claude';
}
