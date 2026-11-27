/**
 * LABELLED replay scenarios. These are scripted chat lines used for demos and
 * integration tests. They are always ingested with `isReplay = true` and
 * shown with a REPLAY badge — they are never presented as live meeting chat.
 */

export interface ScenarioLine {
  /** Milliseconds after scenario start (at speed 1). */
  at: number;
  author: string;
  text: string;
  /** Lines sharing a dupKey simulate the SAME message delivered/observed twice. */
  dupKey?: string;
}

export interface ScenarioControl {
  at: number;
  control: 'ai_outage_start' | 'ai_outage_end' | 'drop_connections';
}

export interface Scenario {
  id: string;
  title: string;
  description: string;
  lines: ScenarioLine[];
  controls?: ScenarioControl[];
}

const s = (at: number, author: string, text: string, dupKey?: string): ScenarioLine => ({ at, author, text, dupKey });

export const SCENARIOS: Record<string, Scenario> = {
  audio_complaints: {
    id: 'audio_complaints',
    title: 'Audio complaints',
    description: 'Three people report no sound in different words; one repeats themselves.',
    lines: [
      s(0, 'Ana Lopez', 'no sound'),
      s(1500, 'Ben Okafor', "can't hear you"),
      s(2200, 'Ana Lopez', 'still no sound??'),
      s(3000, 'Chloe Martin', 'audio gone'),
      s(4200, 'Dev Patel', 'same'),
    ],
  },
  deployment_blocker: {
    id: 'deployment_blocker',
    title: 'Deployment blocker',
    description: 'Several students hit the same 403 on the deploy step; one has an unrelated npm problem.',
    lines: [
      s(0, 'Eli Novak', 'deploy fails with 403 forbidden'),
      s(1800, 'Fay Chen', 'I get a 403 error when I run the deploy command'),
      s(2600, 'Gus Romero', 'npm install fails with EACCES permission denied'),
      s(3500, 'Hana Sato', 'stuck on the deploy step, 403 forbidden here too'),
      s(4500, 'Ivo Petrov', 'same 403'),
    ],
  },
  recurring_question: {
    id: 'recurring_question',
    title: 'Recurring question',
    description: 'The same question about environment variables is asked three ways.',
    lines: [
      s(0, 'Jon Park', 'where do we put the API key environment variable?'),
      s(9000, 'Kai Müller', 'what is the env variable name for the API key?'),
      s(16000, 'Lia Rossi', 'how do I set the API key env variable?'),
    ],
  },
  ordinary_chatter: {
    id: 'ordinary_chatter',
    title: 'Ordinary chatter',
    description: 'Greetings, thanks and jokes — nothing should reach the glasses.',
    lines: [
      s(0, 'Mo Ali', 'hi everyone!'),
      s(800, 'Nia Brown', 'thanks for running this'),
      s(1500, 'Oli Grant', 'lol'),
      s(2400, 'Pia Weber', 'great explanation 👍'),
      s(3100, 'Quin Lee', 'can everyone hear me?'),
    ],
  },
  recovery: {
    id: 'recovery',
    title: 'Recovery and negation',
    description: 'Audio complaints followed by people saying it works again; negations must not count as failures.',
    lines: [
      s(0, 'Ana Lopez', "can't hear you"),
      s(1000, 'Ben Okafor', 'no audio'),
      s(6000, 'Ana Lopez', 'I can hear you now'),
      s(6800, 'Ben Okafor', 'audio is fine now'),
      s(7500, 'Chloe Martin', 'audio is fine for me'),
      s(8200, 'Dev Patel', 'not stuck anymore, thanks'),
    ],
  },
  duplicate_messages: {
    id: 'duplicate_messages',
    title: 'Duplicate deliveries',
    description: 'The same message observed/delivered twice must count once; a genuine repeat by one person still counts as one person.',
    lines: [
      s(0, 'Ana Lopez', 'no sound', 'dup-1'),
      s(10, 'Ana Lopez', 'no sound', 'dup-1'),
      s(600, 'Ana Lopez', 'no sound'),
      s(1200, 'Ana Lopez', 'no sound!!'),
    ],
  },
  ai_outage: {
    id: 'ai_outage',
    title: 'AI outage',
    description: 'AI classification is forced to fail; blockers are grouped by the labelled deterministic fallback.',
    controls: [
      { at: 0, control: 'ai_outage_start' },
      { at: 12000, control: 'ai_outage_end' },
    ],
    lines: [
      s(200, 'Eli Novak', 'docker build fails: no such file Dockerfile'),
      s(1500, 'Fay Chen', 'docker build error, no such file or directory'),
      s(2500, 'Gus Romero', 'stuck, docker build fails with no such file'),
    ],
  },
  disconnection: {
    id: 'disconnection',
    title: 'Disconnection',
    description: 'All live connections for the workshop are dropped, then a problem appears; clients must reconnect and recover it from the snapshot.',
    controls: [{ at: 0, control: 'drop_connections' }],
    lines: [
      s(1500, 'Ana Lopez', "I can't see your screen"),
      s(2500, 'Ben Okafor', 'screen is black'),
      s(3200, 'Chloe Martin', 'your screen share is not showing'),
    ],
  },
  full_demo: {
    id: 'full_demo',
    title: 'Full 2-minute demo',
    description: 'Audio complaints, then a shared deploy blocker, then a recurring question.',
    lines: [
      s(0, 'Ana Lopez', 'no sound'),
      s(1500, 'Ben Okafor', "can't hear you"),
      s(3000, 'Chloe Martin', 'audio gone'),
      s(25000, 'Eli Novak', 'deploy fails with 403 forbidden'),
      s(27000, 'Fay Chen', 'I get a 403 error when I run the deploy command'),
      s(29000, 'Hana Sato', 'stuck on the deploy step, 403 here too'),
      s(50000, 'Jon Park', 'where do we put the API key environment variable?'),
      s(56000, 'Kai Müller', 'what is the env variable name for the API key?'),
      s(60000, 'Mo Ali', 'thanks, this is great'),
    ],
  },
};

export function scenarioDurationMs(sc: Scenario): number {
  return Math.max(0, ...sc.lines.map((l) => l.at), ...(sc.controls ?? []).map((c) => c.at));
}
