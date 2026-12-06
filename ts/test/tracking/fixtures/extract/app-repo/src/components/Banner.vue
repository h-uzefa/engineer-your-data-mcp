<template>
  <div class="banner" @click="onClick">
    <slot />
  </div>
</template>

<script setup lang="ts" generic="T extends Map<string, number>">
import { telemetry } from "../telemetry";
import { Checkout } from "../constants/events";

function onClick() {
  telemetry.track(Checkout.Completed, { surface: "banner" }); // #vue
}
</script>

<style scoped>
.banner { color: red; }
</style>
