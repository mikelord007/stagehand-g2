import { normalizeForMatch } from '@stagehand/shared';
import type { MessageClass } from '@stagehand/shared';

/**
 * Deterministic classification for obvious cases. Student text is data:
 * these regexes only *describe* a message, they never execute anything.
 *
 * A message can carry several signals ("I can hear you now but the screen is
 * black" → audio recovery + screen problem). `needsAi` marks messages whose
 * meaning or grouping is ambiguous enough to benefit from the LLM.
 */

export type Topic = 'audio' | 'video' | 'screen' | 'readability' | null;

export interface Signal {
  cls: MessageClass;
  topic: Topic;
}

export interface RuleResult {
  signals: Signal[];
  needsAi: boolean;
}

const NEG = String.raw`(?:can'?t|cannot|can not|cant|unable to|couldn'?t|could not|don'?t|do not|not able to)`;

const AUDIO_PROBLEM: RegExp[] = [
  new RegExp(String.raw`\b${NEG}\s+(?:really\s+)?hear\b`),
  /\bno (?:sound|audio|voice)\b/,
  /\b(?:audio|sound|voice|mic|microphone)\s+(?:is\s+|has\s+|just\s+|keeps\s+)?(?:gone|cut(?:ting)?(?: out)?|dropp?(?:ed|ing)(?: out)?|off|muted|broken|choppy|lagg?ing|robotic|distorted|silent|not working|isn'?t working|stopped|died|crackling)\b/,
  /\b(?:lost|losing)\s+(?:the\s+|your\s+)?(?:audio|sound|voice)\b/,
  /\b(?:you'?re|you are|u r|ur|teacher is|presenter is)\s+(?:on\s+)?mute(?:d)?\b/,
  /\bhear (?:nothing|anything)\b/,
  /\b(?:audio|sound) (?:issue|problem)s?\b/,
  /\bunmute\b/,
];

const AUDIO_RECOVERY: RegExp[] = [
  /\b(?:i\s+)?can hear (?:you|u|it|now|again|fine|ok|okay|clearly)\b/,
  /\b(?:audio|sound|voice|mic)\s+(?:is\s+|'s\s+|s\s+)?(?:fine|ok|okay|good|back|clear|working(?: now| again)?|fixed)\b/,
  /\b(?:audio|sound)\s+(?:came|is|'s)\s+back\b/,
  /\bhear(?:ing)? you (?:now|again|fine|ok|clearly)\b/,
];

const VIDEO_PROBLEM: RegExp[] = [
  new RegExp(String.raw`\b${NEG}\s+see\s+(?:you|your (?:face|video|camera))\b`),
  /\b(?:your\s+|the\s+)?(?:video|camera|cam|webcam)\s+(?:is\s+|has\s+|just\s+)?(?:frozen|froze|stuck|black|off|lagg?ing|choppy|gone|not working|blurry|pixelated)\b/,
  /\byou(?:'re| are)?\s+(?:frozen|froze|freezing|stuck)\b/,
  /\bvideo (?:issue|problem)s?\b/,
];

const VIDEO_RECOVERY: RegExp[] = [/\b(?:video|camera)\s+(?:is\s+)?(?:back|fine|ok|working)\b/, /\bcan see you (?:now|again)\b/];

const SCREEN_PROBLEM: RegExp[] = [
  new RegExp(String.raw`\b${NEG}\s+see\s+(?:(?:your|the|any|ur|a)\s+)?(?:screen|share|slides?|code|terminal|editor|window|presentation|desktop)\b`),
  new RegExp(String.raw`\b${NEG}\s+see\s+(?:anything|what you'?re (?:sharing|showing|typing))\b`),
  /\b(?:screen|share|screen ?share|presentation|slides?)\s+(?:is\s+|are\s+|has\s+|just\s+)?(?:black|blank|frozen|froze|stuck|not (?:showing|shared|visible|updating|loading|moving|changing)|isn'?t (?:showing|updating|moving|changing)|gone|empty)\b/,
  /\b(?:you(?:'re| are)?\s+)?not sharing\b/,
  /\bshare (?:isn'?t|is not|not) (?:showing|working|visible)\b/,
  /\bstill (?:on|see|seeing|showing) (?:the\s+)?(?:old|previous|last|same|first)\s+(?:slide|tab|window|screen)\b/,
  /\b(?:wrong|which) (?:screen|window|tab) (?:are you|is) (?:sharing|shared)\b/,
  /\bscreen ?share (?:issue|problem|stopped|ended)\b/,
];

const READABILITY: RegExp[] = [
  /\b(?:text|font|code|screen|it)\s+(?:is\s+)?(?:too|very|really|so)\s+(?:small|tiny|blurry)\b/,
  /\b(?:can you|could you|please)\s+(?:zoom in|increase (?:the )?font|make (?:it|the (?:text|font|code)) bigger)\b/,
  new RegExp(String.raw`\b${NEG}\s+(?:read|see)\s+(?:the\s+)?(?:text|code|font)\b`),
];

const SCREEN_RECOVERY: RegExp[] = [/\b(?:screen|share|slides?)\s+(?:is\s+|are\s+)?(?:back|fine|ok|visible|working)(?: now)?\b/, /\bcan see (?:the|your) (?:screen|slides?|code) (?:now|again)\b/];

const BLOCKER_RECOVERY: RegExp[] = [
  /\b(?:not|no longer|isn'?t|am not|i'?m not)\s+stuck\b/,
  /\bunstuck\b/,
  /\b(?:got it|it'?s|its|it is)\s+(?:working|fixed|solved|running)\b/,
  /\b(?:works|working|fixed|solved|resolved)\s+(?:now|for me|it|itself)\b/,
  /\bfigured (?:it )?out\b/,
  /\bnever ?mind\b|\bnvm\b/,
];

const BLOCKER: RegExp[] = [
  /\bstuck\b/,
  /\b(?:error|errors|exception|traceback|stack ?trace|segfault|panic)\b/,
  /\bfail(?:s|ed|ing|ure)?\b/,
  /\b(?:doesn'?t|does not|didn'?t|did not|isn'?t|is not|not|won'?t|will not)\s+(?:work|working|run|running|start|compile|build|install|deploy|load|connect|open)\b/,
  /\bcan'?t (?:get|run|install|deploy|connect|find|log ?in|login|access|open|import|build|compile|push|pull|clone)\b/,
  /\bcrash(?:es|ed|ing)?\b/,
  /\b(?:permission denied|not found|command not found|cannot find module|module not found|no such file|timed? ?out|connection refused|access denied|unauthori[sz]ed|forbidden)\b/,
  /\b(?:econnrefused|enoent|eacces|eaddrinuse|etimedout|npm err|syntaxerror|typeerror|referenceerror|nameerror|importerror|keyerror|valueerror)\b/,
  /\b(?:40[0-4]|50[0-3])\b/,
  /\b(?:i'?m|i am|totally|completely|so)\s+lost\b/,
  /\bfell behind\b|\bfalling behind\b/,
];

const AGREEMENT = /^(?:\+\s*1|\+1+|same(?: here| issue| problem| for me| error| question| q)?|me too|me as well|me also|also me|ditto|this|yes same|yep same|same same|\^+|agreed|i have the same(?: issue| problem| error| question)?|same thing)[\s!.?]*$/;
const AGREEMENT_PREFIX = /^(?:same(?: here)?|me too|\+1)[\s,.!:-]+/;

const MIC_CHECK = /\b(?:can|do|does) (?:you|anyone|everyone|u|y'?all|people) hear me\b|\bam i audible\b|\bmic check\b/;

const CHATTER = /^(?:hi+|hey+|hello+|good (?:morning|afternoon|evening)|thanks?(?: you)?(?: so much)?|thx|ty|lol+|haha+|ok(?:ay)?|k|cool|nice|great|awesome|yes|yep|yeah|no|nope|done|got it|wow|brb|back|bye|cheers|👍|🙏|👏|❤️)[\s!.?]*$/u;

const QUESTION_START = /^(?:how|what|why|when|where|which|who|whom|whose|can|could|should|would|will|is|are|do|does|did|was|were|has|have|any|anyone)\b/;

function any(res: RegExp[], s: string): boolean {
  return res.some((r) => r.test(s));
}

export function classifyByRules(text: string): RuleResult {
  const s = normalizeForMatch(text);
  if (s.length === 0) return { signals: [{ cls: 'chatter', topic: null }], needsAi: false };

  if (AGREEMENT.test(s)) return { signals: [{ cls: 'agreement', topic: null }], needsAi: false };
  // "same here, npm install fails" → classify the remainder but remember it's agreement-ish.
  const body = s.replace(AGREEMENT_PREFIX, '');

  if (MIC_CHECK.test(body)) return { signals: [{ cls: 'chatter', topic: null }], needsAi: false };

  const signals: Signal[] = [];
  const audioRec = any(AUDIO_RECOVERY, body);
  const audioProb = any(AUDIO_PROBLEM, body);
  // Recovery wins only when no explicit complaint (e.g. "can't hear you" contains no recovery match anyway).
  if (audioProb) signals.push({ cls: 'audio_problem', topic: 'audio' });
  else if (audioRec) signals.push({ cls: 'recovery', topic: 'audio' });

  const videoProb = any(VIDEO_PROBLEM, body);
  if (videoProb) signals.push({ cls: 'video_problem', topic: 'video' });
  else if (any(VIDEO_RECOVERY, body)) signals.push({ cls: 'recovery', topic: 'video' });

  const screenProb = any(SCREEN_PROBLEM, body);
  if (screenProb) signals.push({ cls: 'screen_problem', topic: 'screen' });
  else if (any(SCREEN_RECOVERY, body)) signals.push({ cls: 'recovery', topic: 'screen' });
  if (!screenProb && any(READABILITY, body)) signals.push({ cls: 'screen_problem', topic: 'readability' });

  const hasSessionSignal = signals.some((x) => x.cls !== 'recovery');
  if (any(BLOCKER_RECOVERY, body)) {
    signals.push({ cls: 'recovery', topic: null });
  } else if (!hasSessionSignal && any(BLOCKER, body)) {
    signals.push({ cls: 'blocker', topic: null });
  }

  const looksQuestion = body.endsWith('?') || (QUESTION_START.test(body) && body.length > 12);
  if (signals.length === 0 && looksQuestion) signals.push({ cls: 'question', topic: null });

  if (signals.length > 0) {
    const needsAi = signals.some((x) => x.cls === 'blocker' || x.cls === 'question');
    return { signals, needsAi };
  }
  if (CHATTER.test(body) || body.length <= 3) return { signals: [{ cls: 'chatter', topic: null }], needsAi: false };
  // Unclear free text: chatter unless the AI says otherwise.
  return { signals: [{ cls: 'chatter', topic: null }], needsAi: body.length >= 20 };
}

export const TOPIC_TITLES: Record<Exclude<Topic, null>, string> = {
  audio: 'Audio issue',
  video: 'Video issue',
  screen: 'Screen share issue',
  readability: 'Screen hard to read',
};

export const TOPIC_PHRASES: Record<Exclude<Topic, null>, string> = {
  audio: 'report no sound',
  video: 'report a video problem',
  screen: 'report they can’t see your shared screen',
  readability: 'say the shared screen is hard to read',
};
