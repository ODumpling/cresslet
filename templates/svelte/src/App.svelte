<script lang="ts">
  interface Todo {
    id: number;
    text: string;
    done: number;
  }

  let todos = $state<Todo[] | null>(null);
  let text = $state("");
  let error = $state<string | null>(null);

  async function api<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`/api${path}`, {
      ...init,
      headers: { "content-type": "application/json", ...init?.headers },
    });
    if (!res.ok) throw new Error(await res.text());
    return res.json();
  }

  /** Runs a change, then reloads the list; a failure shows under the form. */
  async function run(change?: () => Promise<unknown>) {
    try {
      await change?.();
      todos = await api<Todo[]>("/todos");
      error = null;
    } catch (e) {
      error = String(e);
    }
  }

  function add(e: SubmitEvent) {
    e.preventDefault();
    if (!text.trim()) return;
    run(async () => {
      await api("/todos", { method: "POST", body: JSON.stringify({ text }) });
      text = "";
    });
  }

  const toggle = (t: Todo) => run(() => api(`/todos/${t.id}`, { method: "PATCH", body: JSON.stringify({ done: !t.done }) }));
  const remove = (t: Todo) => run(() => api(`/todos/${t.id}`, { method: "DELETE" }));

  run();
</script>

<main>
  <h1>Todos</h1>
  <form onsubmit={add}>
    <input bind:value={text} placeholder="Add a todo" aria-label="New todo" />
    <button type="submit">Add</button>
  </form>
  {#if error}<p class="error">{error}</p>{/if}
  {#if todos === null}
    {#if !error}<p class="muted">Loading…</p>{/if}
  {:else}
    <ul>
      {#each todos as t (t.id)}
        <li class={{ done: t.done }}>
          <label>
            <input type="checkbox" checked={!!t.done} onchange={() => toggle(t)} />
            {t.text}
          </label>
          <button class="link" onclick={() => remove(t)} aria-label="Delete {t.text}">×</button>
        </li>
      {:else}
        <li class="muted">Nothing yet. Add your first todo above.</li>
      {/each}
    </ul>
  {/if}
</main>

<style>
  /* Scoped to this component; shared styles are in styles.css. */
  h1 { letter-spacing: -0.02em; }
</style>
