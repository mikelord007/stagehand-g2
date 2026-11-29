import type { Snapshot } from '@stagehand/shared';
import { AgendaSection } from './Agenda';
import { MaterialsSection } from './Materials';

/** What the workshop is made of: the agenda first, then the materials answers are drafted from. */
export function PlanScreen({ snapshot }: { snapshot: Snapshot }) {
  return (
    <section className="screen plan" aria-labelledby="pl-title">
      <div className="screen-head">
        <h1 id="pl-title">Plan</h1>
      </div>
      {/* Remount per workshop so a draft never leaks into another workshop's agenda. */}
      <AgendaSection key={snapshot.workshop.id} snapshot={snapshot} />
      <MaterialsSection snapshot={snapshot} />
    </section>
  );
}
