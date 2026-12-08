import { PageHeader } from '../layout/AppShell.js';

/** Stands in for pages that are not built yet. */
export function Placeholder({ title }: { title: string }) {
  return (
    <PageHeader title={title}>
      <p className="muted">This page is on its way.</p>
    </PageHeader>
  );
}
