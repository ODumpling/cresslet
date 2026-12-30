<script setup lang="ts">
import { onMounted, ref } from "vue";

interface Todo {
  id: number;
  text: string;
  done: number;
}

const todos = ref<Todo[] | null>(null);
const text = ref("");
const error = ref<string | null>(null);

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
    todos.value = await api<Todo[]>("/todos");
    error.value = null;
  } catch (e) {
    error.value = String(e);
  }
}

function add() {
  if (!text.value.trim()) return;
  run(async () => {
    await api("/todos", { method: "POST", body: JSON.stringify({ text: text.value }) });
    text.value = "";
  });
}

const toggle = (t: Todo) => run(() => api(`/todos/${t.id}`, { method: "PATCH", body: JSON.stringify({ done: !t.done }) }));
const remove = (t: Todo) => run(() => api(`/todos/${t.id}`, { method: "DELETE" }));

onMounted(() => run());
</script>

<template>
  <main>
    <h1>Todos</h1>
    <form @submit.prevent="add">
      <input v-model="text" placeholder="Add a todo" aria-label="New todo" />
      <button type="submit">Add</button>
    </form>
    <p v-if="error" class="error">{{ error }}</p>
    <p v-if="todos === null && !error" class="muted">Loading…</p>
    <p v-else-if="todos?.length === 0" class="muted">Nothing yet. Add your first todo above.</p>
    <ul v-else-if="todos">
      <li v-for="t in todos" :key="t.id" :class="{ done: t.done }">
        <label>
          <input type="checkbox" :checked="!!t.done" @change="toggle(t)" />
          {{ t.text }}
        </label>
        <button class="link" :aria-label="`Delete ${t.text}`" @click="remove(t)">×</button>
      </li>
    </ul>
  </main>
</template>

<style scoped>
/* Scoped to this component; shared styles are in styles.css. */
h1 { letter-spacing: -0.02em; }
</style>
