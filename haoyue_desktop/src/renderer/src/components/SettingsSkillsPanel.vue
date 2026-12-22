<script setup lang="ts">
import { FolderOpen, LoaderCircle, RefreshCw, Trash2, Upload, Wrench } from '@lucide/vue'
import { onMounted, ref, watch } from 'vue'
import { requestJson } from '../daemon-json'
import OfficialSkillsPanel from './OfficialSkillsPanel.vue'

/**
 * 设置 → 技能 / 扩展中心 → 技能：已安装列表的启停、导入、打开位置与删除，
 * 以及扩展中心下的「技能市场」二级视图。
 *
 * 列表自己加载：外壳只负责分区路由，不再替每个面板兜一层 loading。
 */
interface SkillInfo {
  name: string
  description?: string
  version?: string
  enabled: boolean
  directory: string
  scope: 'workspace' | 'global'
}

const props = defineProps<{
  page?: 'settings' | 'extensions'
  connected: boolean
}>()

const emit = defineEmits<{
  notice: [message: string]
  error: [message: string]
}>()

const skills = ref<SkillInfo[]>([])
const action = ref('')
const pendingDelete = ref<string | null>(null)

/** 扩展页技能类目内的二级视图：本地已安装 / 技能市场。 */
const view = ref<'installed' | 'market'>('installed')

function beginAction(name: string): void {
  action.value = name
  emit('error', '')
}

function endAction(): void {
  action.value = ''
}

function fail(reason: unknown): void {
  emit('error', reason instanceof Error ? reason.message : String(reason))
}

/** 离线时空列表不能写成「尚未配置」——那会被读成"配置丢了"。 */
function emptyCopy(empty: string): string {
  return props.connected ? empty : '运行时未连接，暂时读不到数据（离线 ≠ 没有配置）'
}

async function load(): Promise<void> {
  if (!props.connected) return
  try {
    skills.value = await requestJson<SkillInfo[]>('skill.list')
  } catch (reason) {
    fail(reason)
  }
}

async function toggle(skill: SkillInfo): Promise<void> {
  beginAction(`skill.toggle:${skill.name}`)
  try {
    skills.value = await requestJson<SkillInfo[]>('skill.toggle', { name: skill.name, enabled: !skill.enabled })
  } catch (reason) {
    fail(reason)
  } finally {
    endAction()
  }
}

// 删除技能：全局目录可删，工作区技能属于项目文件（后端会拒绝），这里直接隐藏入口。
// 两段式确认——第一下变成「确认删除」，第二下才真正执行，避免误点丢技能。
async function remove(skill: SkillInfo): Promise<void> {
  if (skill.scope === 'workspace') return
  if (pendingDelete.value !== skill.name) {
    pendingDelete.value = skill.name
    return
  }
  beginAction(`skill.delete:${skill.name}`)
  try {
    skills.value = await requestJson<SkillInfo[]>('skill.delete', { name: skill.name })
    emit('notice', `已删除技能「${skill.name}」`)
  } catch (reason) {
    fail(reason)
  } finally {
    pendingDelete.value = null
    endAction()
  }
}

async function importSkills(): Promise<void> {
  if (!props.connected) return
  const selection = await window.haoyue.selectSkillFiles()
  if (selection.paths.length === 0) return

  beginAction('skill.import')
  try {
    for (const path of selection.paths) skills.value = await requestJson<SkillInfo[]>('skill.import', { path })
    emit('notice', `已导入 ${selection.paths.length} 个全局技能`)
  } catch (reason) {
    fail(reason)
  } finally {
    endAction()
  }
}

function showPath(path: string): void {
  void window.haoyue.showItemInFolder(path)
}

onMounted(() => {
  void load()
})
watch(
  () => props.connected,
  (connected) => {
    if (connected) void load()
  }
)
</script>

<template>
  <div class="settings-section-heading">
    <div>
      <h3>技能</h3>
      <p v-if="props.page !== 'extensions' || view === 'installed'">
        {{ skills.filter((skill) => skill.enabled).length }} 已启用
      </p>
    </div>
    <div class="row-actions">
      <div v-if="props.page === 'extensions'" class="segmented-control">
        <button :class="{ active: view === 'installed' }" @click="view = 'installed'">已安装</button>
        <button :class="{ active: view === 'market' }" @click="view = 'market'">技能市场</button>
      </div>
      <button class="icon-button" title="刷新" @click="load">
        <RefreshCw :size="17" />
      </button>
      <button
        v-if="view === 'installed' || props.page !== 'extensions'"
        class="secondary-button"
        :disabled="action === 'skill.import'"
        @click="importSkills"
      >
        <LoaderCircle v-if="action === 'skill.import'" class="spin" :size="15" />
        <Upload v-else :size="15" />导入技能
      </button>
    </div>
  </div>

  <OfficialSkillsPanel v-if="props.page === 'extensions' && view === 'market'" @changed="load" />

  <template v-else>
    <section class="settings-list">
      <div v-if="skills.length === 0" class="empty-settings">
        {{ emptyCopy('尚未发现技能，可导入 .md 或 .zip 文件') }}
      </div>
      <div v-for="skill in skills" :key="skill.name" class="settings-list-row skill-row">
        <Wrench :size="17" />
        <div class="list-main">
          <div>
            <strong :title="skill.name">{{ skill.name }}</strong>
            <span class="inline-badge">{{ skill.scope === 'workspace' ? '工作区' : '全局' }}</span>
            <span v-if="skill.version" class="version-text">v{{ skill.version }}</span>
          </div>
          <small>{{ skill.description || skill.directory }}</small>
        </div>
        <div class="row-controls">
          <button class="icon-button compact" title="打开位置" @click="showPath(skill.directory)">
            <FolderOpen :size="15" />
          </button>
          <button
            class="switch-control"
            :class="{ active: skill.enabled }"
            :aria-label="skill.enabled ? '禁用' : '启用'"
            @click="toggle(skill)"
          >
            <span />
          </button>
          <button
            v-if="skill.scope !== 'workspace'"
            class="icon-button compact danger-icon"
            :class="{ 'confirm-delete': pendingDelete === skill.name }"
            :title="pendingDelete === skill.name ? '再次点击确认删除' : '删除技能（仅全局安装副本）'"
            :aria-label="pendingDelete === skill.name ? '确认删除技能' : '删除技能'"
            :disabled="action === `skill.delete:${skill.name}`"
            @click="remove(skill)"
          >
            <LoaderCircle v-if="action === `skill.delete:${skill.name}`" class="spin" :size="15" />
            <template v-else-if="pendingDelete === skill.name">确认</template>
            <Trash2 v-else :size="15" />
          </button>
        </div>
      </div>
    </section>
  </template>
</template>
