<script lang="ts">
  import StackExperience from '#lib/components/Stack/StackExperience.svelte';
</script>

<svelte:head>
  <title>Contract stack — interfaces and gas | xln</title>
  <meta
    name="description"
    content="Every contract of the xln stack: bytecode size, deploy gas, each external function with its measured gas, and a builder that predicts the gas of a batch."
  />
</svelte:head>

<StackExperience />
