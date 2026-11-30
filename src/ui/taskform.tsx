/** @jsxImportSource hono/jsx */
// "Turn this into a task" form, usable on any record page. Posts to POST /tasks.
import type { FC } from 'hono/jsx';
import { listUsers } from '../lib/auth.ts';
import { all } from '../db/db.ts';
import { UserSelect } from './components.tsx';

export const NewTaskForm: FC<{
  entityType?: string | null;
  entityId?: number | null;
  returnTo: string;
  title?: string;
  doneCriteria?: string;
  ownerId?: number | null;
  open?: boolean;
  label?: string;
}> = ({ entityType, entityId, returnTo, title, doneCriteria, ownerId, open, label = 'Create a task for this' }) => {
  const users = listUsers();
  const projects = all<{ id: number; name: string }>(`SELECT id, name FROM projects WHERE status = 'active' ORDER BY name`);
  return (
    <details open={open}>
      <summary>{label}</summary>
      <form method="post" action="/tasks" class="stack-form">
        <input type="hidden" name="entity_type" value={entityType ?? ''} />
        <input type="hidden" name="entity_id" value={entityId ? String(entityId) : ''} />
        <input type="hidden" name="return_to" value={returnTo} />
        <label class="field">Task<input type="text" name="title" required value={title ?? ''} placeholder="What needs to happen" /></label>
        <label class="field">Done when… <span class="hint">What exactly should be checked and handed back?</span>
          <textarea name="done_criteria" placeholder="e.g. Count SKU X at Toronto; report counted vs system qty and the adjustment made">{doneCriteria ?? ''}</textarea>
        </label>
        <div class="form-grid">
          <label class="field">Owner<UserSelect name="owner_id" users={users} value={ownerId ?? null} /></label>
          <label class="field">Reviewer <span class="hint">optional</span><UserSelect name="reviewer_id" users={users} noneLabel="— No review —" /></label>
          <label class="field">Due<input type="date" name="due" /></label>
          <label class="field">Priority
            <select name="priority"><option value="normal">Normal</option><option value="high">High</option><option value="urgent">Urgent</option><option value="low">Low</option></select>
          </label>
          <label class="field">Project<select name="project_id"><option value="">— None —</option>{projects.map((p) => <option value={p.id}>{p.name}</option>)}</select></label>
        </div>
        <div><button class="btn primary">Create task</button></div>
      </form>
    </details>
  );
};
