<script lang="ts">
  import { page } from '$app/state';
  import DeviceDetails from '#lib/components/DeviceDetails.svelte';

  let id = $derived(page.params.id);
</script>

{#if id}
  {#key id}
    <DeviceDetails {id} />
  {/key}
{/if}
