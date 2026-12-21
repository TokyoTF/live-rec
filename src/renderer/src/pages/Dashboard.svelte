<script>
  import StatusBar from '@components/StatusBar.svelte'
  import AddLiveModal from '@components/AddLiveModal.svelte'
  import CamCard from '@components/CamCard.svelte'
  import History from '@components/History.svelte'
  import Stats from './Stats.svelte'
  import {
    recordings,
    isLoaded,
    updateAllStatus,
    orderByStatus,
    setOrderByStatus,
    viewMode,
    setViewMode,
    groupBy,
    providers,
    notify,
    allTags,
    showTags
  } from '@lib/store.js'
  import {
    SettingsIcon,
    LayoutGrid,
    LayoutList,
    RefreshCcwIcon,
    Trash2Icon,
    ArrowUpDownIcon,
    Video,
    Film,
    Search,
    X,
    Tag,
    BarChart3
  } from 'lucide-svelte'
  import { tooltip } from '@lib/tooltip.js'
  import { onMount, onDestroy } from 'svelte'

  let activeTab = $state('cameras')
  let filter = $state('all')
  let searchQuery = $state('')
  let searchInput = $state(null)
  let searchOpen = $state(false)
  let tagFilter = $state('')
  let searchWrapper = $state(null)

  function toggleSearch() {
    searchOpen = !searchOpen
    if (searchOpen) {
      setTimeout(() => searchInput?.focus(), 50)
    } else {
      searchQuery = ''
    }
  }

  const handleKeydown = (e) => {
    if (e.ctrlKey && e.key === 'f') {
      e.preventDefault()
      toggleSearch()
    }
    if (e.key === 'Escape' && searchOpen) {
      searchOpen = false
      searchQuery = ''
    }
  }

  onMount(() => {
    window.addEventListener('keydown', handleKeydown)
  })
  onDestroy(() => {
    window.removeEventListener('keydown', handleKeydown)
  })

  let filteredRecordings = $derived.by(() => {
    let recs = $recordings
    if (filter === 'online') recs = recs.filter((r) => r.status === 'online')
    else if (filter === 'recording') recs = recs.filter((r) => r.statusRec === true)
    else if (filter === 'offline')
      recs = recs.filter((r) => r.status === 'offline' || r.status === 'private')
    else if (filter === 'private') recs = recs.filter((r) => r.status === 'private')

    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase().trim()
      recs = recs.filter((r) => r.nametag?.toLowerCase().includes(q))
    }
    if (tagFilter) {
      recs = recs.filter((r) => (r.tags || []).includes(tagFilter))
    }
    return recs
  })

  let groupedRecordings = $derived.by(() => {
    const recs = filteredRecordings
    const groupKey = $groupBy
    const shouldSortByStatus = $orderByStatus
    if (groupKey === 'none') return null

    const groups = {}
    recs.forEach((rec) => {
      let key = 'Other'
      if (groupKey === 'site') key = rec.provider || 'Other'
      else if (groupKey === 'group') key = rec.group || 'No Group'

      if (!groups[key]) groups[key] = []
      groups[key].push(rec)
    })

    const statusOrder = 'onlineloadingprivateofflinenotexist'
    Object.keys(groups).forEach((key) => {
      if (shouldSortByStatus) {
        groups[key] = [...groups[key]].sort(
          (a, b) => statusOrder.indexOf(String(a.status)) - statusOrder.indexOf(String(b.status))
        )
      }
    })

    return Object.fromEntries(Object.entries(groups).sort((a, b) => a[0].localeCompare(b[0])))
  })

  const filterTabs = [
    { key: 'all', label: 'All' },
    { key: 'online', label: 'Online' },
    { key: 'recording', label: 'Recording' },
    { key: 'private', label: 'Private' },
    { key: 'offline', label: 'Offline' }
  ]
</script>

<div class="flex flex-col h-full">
  <StatusBar />

  <!-- Toolbar -->
  <div class="relative flex items-center gap-4 px-4 py-3 border-b border-white/5">
    <!-- Main tabs: Cameras, History, Stats -->
    <div
      class="flex items-center gap-1 p-1 bg-surface-800 rounded-full border border-white/5 w-fit"
    >
      <button
        class="px-4 py-1.5 text-[11px] font-bold rounded-full transition-all cursor-pointer {activeTab ===
        'cameras'
          ? 'bg-white/10 text-white'
          : 'text-white/40 hover:text-white/60'}"
        onclick={() => (activeTab = 'cameras')}
      >
        <span class="flex items-center gap-1.5"><Video size={12} /> Cameras</span>
      </button>
      <button
        class="px-4 py-1.5 text-[11px] font-bold rounded-full transition-all cursor-pointer {activeTab ===
        'history'
          ? 'bg-white/10 text-white'
          : 'text-white/40 hover:text-white/60'}"
        onclick={() => (activeTab = 'history')}
      >
        <span class="flex items-center gap-1.5"><Film size={12} /> History</span>
      </button>
      <button
        class="px-4 py-1.5 text-[11px] font-bold rounded-full transition-all cursor-pointer {activeTab ===
        'stats'
          ? 'bg-white/10 text-white'
          : 'text-white/40 hover:text-white/60'}"
        onclick={() => (activeTab = 'stats')}
      >
        <span class="flex items-center gap-1.5"><BarChart3 size={12} /> Stats</span>
      </button>
    </div>

    <!-- Filter tabs: All, Online, Recording, Offline -->
    <div
      class="flex items-center gap-1 p-1 bg-surface-800 rounded-full border border-white/5 w-fit"
    >
      {#each filterTabs as tab}
        <button
          class="px-3 py-1.5 text-[11px] font-bold rounded-full transition-all cursor-pointer {filter ===
          tab.key
            ? 'bg-white/10 text-white'
            : 'text-white/40 hover:text-white/60'}"
          onclick={() => (filter = tab.key)}
        >
          {tab.label}
        </button>
      {/each}
    </div>

    <!-- Search Button -->
    {#if activeTab === 'cameras'}
      <div class="relative" bind:this={searchWrapper}>
        <button
          onclick={toggleSearch}
          class="p-2 transition-all cursor-pointer rounded-full {searchOpen
            ? 'bg-accent-500/30 text-accent-400'
            : 'bg-surface-600 hover:bg-surface-600/50 text-[#e3e3e3]'}"
          {@attach tooltip('Search Camera (Ctrl+F)')}
        >
          <Search size={16} />
        </button>
        {#if searchOpen}
          <div class="absolute top-full left-1/2 -translate-x-1/2 mt-2 z-50">
            <div
              class="w-64 px-3 py-1.5 bg-surface-800 border border-white/10 rounded-full shadow-lg shadow-black/40 flex items-center gap-1.5"
            >
              <Search size={12} class="text-white/30 shrink-0" />
              <input
                bind:this={searchInput}
                type="text"
                value={searchQuery}
                oninput={(e) => (searchQuery = e.target.value)}
                placeholder="Search camera..."
                class="flex-1 bg-transparent text-[11px] text-white/80 placeholder-white/25 outline-none min-w-0"
              />
              {#if searchQuery}
                <button
                  onclick={() => {
                    searchQuery = ''
                    searchInput?.focus()
                  }}
                  class="p-0.5 rounded-full hover:bg-surface-600 text-white/30 hover:text-white/60 transition-colors cursor-pointer shrink-0"
                >
                  <X size={10} />
                </button>
              {/if}
            </div>
          </div>
        {/if}
      </div>
    {/if}

    <div class="flex-1"></div>
    <AddLiveModal />
    <div class="w-px h-5 bg-white/10"></div>
    <!-- Action buttons: Sort, Refresh, Clear Offline -->
    <div class="flex items-center gap-1.5">
      <button
        onclick={() => setOrderByStatus(!$orderByStatus)}
        class="p-2 transition-all cursor-pointer rounded-full {$orderByStatus
          ? 'bg-surface-600 hover:bg-surface-600/50 text-[#e3e3e3]'
          : 'bg-surface-600 hover:bg-surface-600/50 text-[#e3e3e3]'}"
        {@attach tooltip('Sort: ' + ($orderByStatus ? 'Online First' : 'Default Order'))}
      >
        <ArrowUpDownIcon size={16} />
      </button>

      <button
        onclick={() => {
          updateAllStatus()
          notify('Refreshing all cameras...', 'info', 2000)
        }}
        class="p-2 text-[#e3e3e3] transition-all cursor-pointer bg-surface-600 hover:bg-surface-600/50 rounded-full"
        {@attach tooltip('Refresh All')}
      >
        <RefreshCcwIcon size={16} />
      </button>
    </div>

    <!-- Divider -->
    <div class="w-px h-5 bg-white/10"></div>

    <!-- View Toggle & Add Live -->
    <div class="flex items-center gap-1.5">
      <div class="flex items-center bg-surface-600 rounded-lg p-0.5">
        <button
          class="p-1.5 transition-all cursor-pointer rounded-md {$viewMode === 'grid'
            ? 'bg-surface-400/50 text-white'
            : 'text-gray-400 hover:text-white'}"
          onclick={() => setViewMode('grid')}
          {@attach tooltip('Grid View')}
        >
          <LayoutGrid size={16} />
        </button>
        <button
          class="p-1.5 transition-all cursor-pointer rounded-md {$viewMode === 'list'
            ? 'bg-surface-500 text-white'
            : 'text-gray-400 hover:text-white'}"
          onclick={() => setViewMode('list')}
          {@attach tooltip('List View')}
        >
          <LayoutList size={16} />
        </button>
      </div>
    </div>
  </div>

  <!-- Tag Filter Row -->
  {#if activeTab === 'cameras' && $showTags && $allTags.length > 0}
    <div class="flex items-center gap-1.5 px-4 py-1.5 border-white/5">
      {#each $allTags as t}
        <button
          class="px-2 py-0.5 text-[10px] font-medium rounded-full transition-all cursor-pointer {tagFilter ===
          t
            ? 'bg-accent-500/30 text-accent-400 border border-accent-500/30'
            : 'bg-surface-700 text-white/50 hover:text-white/70 border border-white/5'}"
          onclick={() => (tagFilter = tagFilter === t ? '' : t)}
        >
          {t}
        </button>
      {/each}
    </div>
  {/if}

  {#snippet camGrid(items)}
    <div
      class={$viewMode === 'grid'
        ? 'grid grid-cols-[repeat(auto-fill,minmax(230px,1fr))] gap-3'
        : 'flex flex-col gap-2'}
    >
      {#each items as item (item.nametag + '-' + item.provider)}
        {#if item.nametag}
          <CamCard
            nametag={item.nametag}
            statusRec={item.statusRec}
            thumb={item.thumb}
            provider={item.provider}
            status={item.status}
            resolutions={item.resolutions}
            timeRec={item.timeFormat}
            paused={item.paused}
            codec={item.codec}
            stats={item.stats}
            recoveryPending={item._recoveryPending}
            tags={item.tags || []}
            outputPath={item.outputPath}
            recUrl={item.recUrl}
            recResolution={item.recResolution}
            recProvider={item.recProvider}
            retryCount={item.retryCount}
            retryMax={item.retryMax}
            concat={item.concat}
          />
        {/if}
      {/each}
    </div>
  {/snippet}

  {#if activeTab === 'history'}
    <History />
  {:else if activeTab === 'stats'}
    <Stats />
  {:else}
    <!-- Grid -->
    <div class="flex-1 overflow-y-auto p-4">
      {#if !$isLoaded}
        <div class="flex items-center justify-center h-full">
          <div class="spinner"></div>
        </div>
      {:else if filteredRecordings.length === 0}
        <div class="flex flex-col items-center justify-center h-full gap-3 text-white/30">
          <SettingsIcon size={40} strokeWidth={1} />
          {#if searchQuery.trim()}
            <p class="text-sm">No cameras match "{searchQuery}"</p>
          {:else}
            <p class="text-sm">
              {filter === 'all' ? 'No cameras added yet' : `No ${filter} cameras`}
            </p>
            {#if filter === 'all'}
              {#if $providers.length === 0}
                <div
                  class="flex flex-col items-center gap-2 mt-2 px-6 py-4 rounded-2xl bg-accent-500/5 border border-accent-500/10"
                >
                  <p class="text-xs text-accent-400 font-medium">No extensions installed</p>
                  <p class="text-[10px] text-white/40 text-center max-w-50">
                    Extensions are required to fetch camera information. Open the extensions menu to
                    download them from GitHub.
                  </p>
                </div>
              {:else}
                <p class="text-xs">Click "Add Live" to get started</p>
              {/if}
            {/if}
          {/if}
        </div>
      {:else if !groupedRecordings}
        {@render camGrid(filteredRecordings)}
      {:else}
        <!-- Grouped View -->
        <div class="space-y-8">
          {#each Object.entries(groupedRecordings) as [groupName, items]}
            <div class="space-y-4">
              <div class="flex items-center gap-3 px-1">
                <h3 class="text-sm font-bold text-white/60 uppercase tracking-widest">
                  {groupName}
                </h3>
                <div class="h-px flex-1 bg-white/5"></div>
                <span class="text-[10px] font-medium text-white/30">{items.length} CAMERAS</span>
              </div>

              {@render camGrid(items)}
            </div>
          {/each}
        </div>
      {/if}
    </div>
  {/if}
</div>
