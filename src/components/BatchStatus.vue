<script setup lang="ts">
import { computed } from 'vue'
import { S } from '@/lib/strings'
import type { BatchRow } from '@/stores/profile'
import type { BatchView } from '@/types/api'
import Spinner from './Spinner.vue'

/**
 * A bulk job: summary ("Batch 7/50 · 63/500 done · 2 failed"), progress bar, Cancel, the videos of
 * the current batch, and the ones that were not sent. Only the current batch is listed, so a
 * 500-video job stays light on low-end phones.
 */
const props = defineProps<{
  job: BatchView
  rows: BatchRow[]
  failedRows: BatchRow[]
  cancelling: boolean
  /** The server forgot the job: stop showing it as running. */
  lost: boolean
  canOpenChat: boolean
}>()

const emit = defineEmits<{ openChat: []; cancel: [] }>()

const running = computed(() => props.job.state === 'running' && !props.lost)
const title = computed(() =>
  props.lost
    ? S.batchLostTitle
    : running.value
      ? S.batchTitle
      : props.job.state === 'cancelled'
        ? S.batchCancelledTitle
        : S.batchDoneTitle,
)
const summary = computed(() =>
  props.lost
    ? S.batchLost
    : running.value
      ? S.batchProgress(
          props.job.batch,
          props.job.batches,
          props.job.done,
          props.job.total,
          props.job.failed,
        )
      : S.batchSummary(props.job.done, props.job.total, props.job.failed),
)
/** Share of videos that are final (sent, not sent or cancelled). */
const fraction = computed(() => {
  const j = props.job
  return j.total ? (j.done + j.failed + j.cancelled) / j.total : 0
})
</script>

<template>
  <section class="flex flex-col gap-3" aria-labelledby="batch-title">
    <div class="card px-5 py-5 text-center">
      <h2 id="batch-title" tabindex="-1" class="text-[20px] font-extrabold">{{ title }}</h2>
      <p class="mt-1 text-[14px] text-hint">@{{ job.username }} · {{ S.batchBody }}</p>
      <p class="mt-2 text-[14px] font-bold tabular-nums text-accent" role="status">
        {{ summary }}
      </p>
      <div
        class="mt-3 h-2 w-full overflow-hidden rounded-full bg-muted"
        role="progressbar"
        aria-valuemin="0"
        aria-valuemax="100"
        :aria-valuenow="Math.round(fraction * 100)"
        :aria-label="summary"
      >
        <div
          class="h-full rounded-full bg-brand transition-[width] duration-500"
          :style="{ width: `${Math.round(fraction * 100)}%` }"
        />
      </div>
      <p v-if="running && cancelling" class="mt-3 text-[13px] text-hint">
        {{ S.cancellingBatch }}
      </p>
      <div class="mt-4 flex flex-col gap-2">
        <button v-if="canOpenChat" type="button" class="btn-soft w-full" @click="emit('openChat')">
          {{ S.openChat }}
        </button>
        <button
          v-if="running && !cancelling"
          type="button"
          class="btn-danger w-full"
          @click="emit('cancel')"
        >
          {{ S.cancelBatch }}
        </button>
      </div>
    </div>

    <template v-if="rows.length">
      <p class="section-label px-1">{{ S.batchCurrent(job.batch, job.batches) }}</p>
      <ul class="card divide-y divide-line overflow-hidden" role="list">
        <li v-for="row in rows" :key="row.videoId" class="flex items-center gap-3 px-3 py-2.5">
          <div class="h-14 w-10 shrink-0 overflow-hidden rounded-lg bg-muted">
            <img
              v-if="row.thumbnail"
              :src="row.thumbnail"
              alt=""
              loading="lazy"
              referrerpolicy="no-referrer"
              class="h-full w-full object-cover"
            />
          </div>
          <p class="line-clamp-2 min-w-0 flex-1 text-[14px] leading-snug">
            {{ row.title || S.untitled }}
          </p>
          <span
            class="flex shrink-0 items-center gap-1.5 text-[12px] font-bold"
            :class="{
              'text-hint':
                row.status === 'queued' || row.status === 'working' || row.status === 'cancelled',
              'text-accent': row.status === 'done',
              'text-danger': row.status === 'failed',
            }"
          >
            <Spinner v-if="row.status === 'working'" :size="16" />
            {{ S.batchItem[row.status] }}
          </span>
        </li>
      </ul>
    </template>

    <template v-if="failedRows.length">
      <p class="section-label px-1">{{ S.batchFailedTitle(failedRows.length) }}</p>
      <p class="px-1 text-[12px] text-hint">{{ S.batchFailedHint }}</p>
      <ul class="card divide-y divide-line overflow-hidden" role="list">
        <li
          v-for="row in failedRows"
          :key="row.videoId"
          class="truncate px-3 py-2.5 text-[14px] text-danger"
        >
          {{ row.title || row.url || S.untitled }}
        </li>
      </ul>
    </template>
  </section>
</template>
