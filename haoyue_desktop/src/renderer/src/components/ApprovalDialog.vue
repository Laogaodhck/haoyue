<script setup lang="ts">
/**
 * 「本次允许」审批浮层：内置高危守卫挂起执行类工具调用时弹出。
 * 从 App.vue 拆出——它只依赖审批请求本身与忙碌态，是外壳里最容易独立的一块。
 */
defineProps<{
  approval: { tool?: string; summary?: string; reason?: string } | null
  busy: boolean
}>()

const emit = defineEmits<{
  respond: [allowed: boolean]
}>()
</script>

<template>
  <Teleport to="body">
    <Transition name="modal-fade">
      <div v-if="approval" class="modal-backdrop">
        <section class="approval-dialog" role="alertdialog" aria-modal="true" aria-labelledby="approval-title">
          <header class="approval-header">
            <h2 id="approval-title">高危操作需要你的确认</h2>
          </header>
          <div class="approval-body">
            <p class="approval-tool">
              工具 <code>{{ approval.tool || '未知工具' }}</code> 被内置高危守卫拦截
            </p>
            <p v-if="approval.summary" class="approval-summary">
              {{ approval.summary }}
            </p>
            <p class="approval-reason">拦截原因：{{ approval.reason }}</p>
            <p class="approval-note">
              「本次允许」只放行当前这一次调用；拒绝或 120 秒无响应按拒绝处理。
              如需长期放行，请在配置 <code>agent.toolPolicy.allow</code> 中添加规则。
            </p>
          </div>
          <footer class="approval-footer">
            <button class="ghost-button" :disabled="busy" @click="emit('respond', false)">拒绝</button>
            <button class="primary-button" :disabled="busy" @click="emit('respond', true)">本次允许</button>
          </footer>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>
