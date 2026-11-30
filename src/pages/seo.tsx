/** @jsxImportSource hono/jsx */
import type { App } from '../http.ts';
import { Layout, Forbidden } from '../ui/layout.tsx';
import { allowed } from '../http.ts';

export function register(app: App) {
  app.get('/seo', (c) => {
    const user = c.get('user');
    if (!allowed(c, 'seo')) return c.html(<Forbidden user={user} module="seo" />, 403);
    return c.html(
      <Layout title="Website & SEO" user={user} active="seo" flash={c.get('flash')}>
        <div class="card empty">Being built.</div>
      </Layout>,
    );
  });
}
