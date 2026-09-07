import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSearchParams, Link, useNavigate } from 'react-router-dom';
import { CheckSquare, Folder, ArrowLeft, Plus, Play, Square, Trash2, X } from 'lucide-react';
import SearchBar from '../components/SearchBar';
import ImageWithFallback from '../components/ImageWithFallback';
import { api, ItemsResponse } from '../lib/api';
import { useDebounce } from '../hooks/useDebounce';

const PAGE_SIZE = 30;

const ImagesPage: React.FC = () => {
  const [searchParams, setSearchParams] = useSearchParams();
  const [searchQuery, setSearchQuery] = useState('');
  const debouncedSearchQuery = useDebounce(searchQuery, 600);
  const currentFolderId = searchParams.get('folder');
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [isSelectionMode, setIsSelectionMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const loadMoreRef = useRef<HTMLDivElement | null>(null);
  const restoredScrollKey = useRef<string | null>(null);

  const galleryKey = useMemo(
    () => ['media-gallery', currentFolderId || null, debouncedSearchQuery || null] as const,
    [currentFolderId, debouncedSearchQuery]
  );
  const scrollStorageKey = `media-scroll:${currentFolderId || 'root'}:${debouncedSearchQuery || ''}`;

  const { data: folders } = useQuery({ queryKey: ['folders'], queryFn: api.getFolders, staleTime: 10 * 60 * 1000 });
  const currentFolder = folders?.find(folder => folder.id === currentFolderId);
  const subfolders = folders?.filter(folder => folder.parent_id === currentFolderId && (folder.content_types.length === 0 || folder.content_types.includes('image'))) || [];

  const { data, isLoading, error, hasNextPage, fetchNextPage, isFetchingNextPage } = useInfiniteQuery<ItemsResponse>({
    queryKey: galleryKey,
    initialPageParam: 0,
    queryFn: ({ pageParam }) => api.getItems({ type: 'image', folder: currentFolderId || undefined, q: debouncedSearchQuery || undefined, sort: 'uploaded_at_desc', limit: PAGE_SIZE, offset: Number(pageParam) }),
    getNextPageParam: (lastPage, _pages, lastPageParam) => {
      const nextOffset = Number(lastPageParam) + PAGE_SIZE;
      return nextOffset < lastPage.meta.count ? nextOffset : undefined;
    },
    staleTime: 10 * 60 * 1000,
    gcTime: 30 * 60 * 1000,
    retry: 2,
  });

  const items = useMemo(() => data?.pages.flatMap(page => page.data.items) || [], [data]);
  const totalCount = data?.pages[0]?.meta.count || 0;
  const hasSearch = !!debouncedSearchQuery;

  useEffect(() => {
    setSelectedIds(new Set());
    setIsSelectionMode(false);
    restoredScrollKey.current = null;
  }, [currentFolderId, debouncedSearchQuery]);

  useEffect(() => {
    if (restoredScrollKey.current === scrollStorageKey || !items.length) return;
    restoredScrollKey.current = scrollStorageKey;
    const savedPosition = Number(sessionStorage.getItem(scrollStorageKey));
    if (Number.isFinite(savedPosition) && savedPosition > 0) requestAnimationFrame(() => window.scrollTo({ top: savedPosition, behavior: 'auto' }));
  }, [items.length, scrollStorageKey]);

  useEffect(() => () => { sessionStorage.setItem(scrollStorageKey, String(window.scrollY)); }, [scrollStorageKey]);

  useEffect(() => {
    const target = loadMoreRef.current;
    if (!target || !hasNextPage || isFetchingNextPage) return;
    const observer = new IntersectionObserver(([entry]) => { if (entry.isIntersecting) void fetchNextPage(); }, { rootMargin: '600px 0px' });
    observer.observe(target);
    return () => observer.disconnect();
  }, [fetchNextPage, hasNextPage, isFetchingNextPage]);

  const deleteMediaMutation = useMutation({
    mutationFn: async (ids: string[]) => {
      const failed: string[] = [];
      for (const id of ids) if (!await api.deleteItem(id)) failed.push(id);
      if (failed.length) throw new Error(`Не удалось удалить: ${failed.length}`);
      return ids;
    },
    onSuccess: deletedIds => {
      const deleted = new Set(deletedIds);
      queryClient.setQueryData<{ pages: ItemsResponse[]; pageParams: unknown[] }>(galleryKey, cached => !cached ? cached : ({
        ...cached,
        pages: cached.pages.map(page => ({ ...page, data: { ...page.data, items: page.data.items.filter(item => !deleted.has(item.id)) }, meta: { ...page.meta, count: Math.max(0, page.meta.count - deleted.size) } })),
      }));
      setSelectedIds(new Set());
      queryClient.invalidateQueries({ queryKey: ['items'] });
    },
  });

  const getTileHeightClass = (id: string, index: number, mediaType?: string | null) => {
    if (mediaType === 'video') return '[grid-row:span_16]';
    const variants = ['[grid-row:span_10]', '[grid-row:span_12]', '[grid-row:span_14]', '[grid-row:span_16]', '[grid-row:span_18]'];
    return variants[[...id].reduce((sum, char) => sum + char.charCodeAt(0), index) % variants.length];
  };

  const handleFolderClick = (folderId: string) => { setSearchParams({ folder: folderId }); setSearchQuery(''); window.scrollTo({ top: 0 }); };
  const handleBackClick = () => { setSearchParams(currentFolder?.parent_id ? { folder: currentFolder.parent_id } : {}); setSearchQuery(''); window.scrollTo({ top: 0 }); };
  const toggleSelected = (id: string) => setSelectedIds(current => { const next = new Set(current); next.has(id) ? next.delete(id) : next.add(id); return next; });
  const confirmDelete = (ids: string[]) => {
    if (!ids.length || deleteMediaMutation.isPending) return;
    const description = ids.length === 1 ? 'этот медиафайл' : `${ids.length} медиафайлов`;
    if (window.confirm(`Удалить ${description}? Это нельзя отменить.`)) void deleteMediaMutation.mutate(ids);
  };

  if (isLoading) return <div className="p-4 animate-pulse space-y-4"><div className="h-12 bg-gray-800 rounded-lg" /><div className="grid grid-cols-2 gap-4">{[...Array(8)].map((_, index) => <div key={index} className="aspect-square bg-gray-800 rounded-lg" />)}</div></div>;
  if (error) return <div className="p-4"><div className="bg-red-900/50 border border-red-700 rounded-lg p-4 text-red-300">Ошибка загрузки изображений</div></div>;

  const breadcrumb = (() => {
    if (!currentFolder || !folders) return [];
    const path = []; let folder = currentFolder;
    while (folder) { path.unshift(folder); folder = folders.find(candidate => candidate.id === folder.parent_id); }
    return path;
  })();

  return <div className="p-4 max-w-6xl mx-auto">
    <div className="mb-6">
      <div className="flex items-center justify-between gap-3 mb-4">
        <h1 className="text-2xl font-bold text-gray-100 flex items-center space-x-2"><span>{currentFolder ? currentFolder.name : 'Медиа'}</span><span className="text-sm text-gray-500 font-normal">(фото, GIF, видео)</span></h1>
        <div className="flex items-center gap-2">
          <button onClick={() => { setIsSelectionMode(value => !value); setSelectedIds(new Set()); }} className="flex items-center gap-2 bg-gray-800 hover:bg-gray-700 text-gray-200 px-3 py-2 rounded-lg transition-colors text-sm">{isSelectionMode ? <X className="w-4 h-4" /> : <CheckSquare className="w-4 h-4" />}<span>{isSelectionMode ? 'Готово' : 'Выбрать'}</span></button>
          <Link to={`/admin/upload?type=image${currentFolderId ? `&folder=${currentFolderId}` : ''}`} className="flex items-center gap-2 bg-emerald-600 hover:bg-emerald-700 text-white px-3 py-2 rounded-lg transition-colors text-sm"><Plus className="w-4 h-4" /><span>Медиа</span></Link>
        </div>
      </div>
      <div className="flex items-center space-x-2 text-sm"><button onClick={() => { setSearchParams({}); setSearchQuery(''); window.scrollTo({ top: 0 }); }} className={!currentFolderId ? 'text-emerald-500' : 'text-gray-400 hover:text-emerald-500'}>Media</button>{breadcrumb.map((folder, index) => <React.Fragment key={folder.id}><span className="text-gray-600">/</span><button onClick={() => handleFolderClick(folder.id)} className={index === breadcrumb.length - 1 ? 'text-emerald-500' : 'text-gray-400 hover:text-emerald-500'}>{folder.name}</button></React.Fragment>)}</div>
      {currentFolderId && <button onClick={handleBackClick} className="flex items-center gap-2 text-gray-400 hover:text-emerald-500 mt-3"><ArrowLeft className="w-4 h-4" /><span>Назад</span></button>}
      <div className="mt-5"><SearchBar value={searchQuery} onChange={setSearchQuery} placeholder="Поиск по медиа-файлам..." /></div>
    </div>
    {subfolders.length > 0 && <div className="mb-6"><h3 className="text-lg font-semibold text-gray-100 mb-3">Папки</h3><div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">{subfolders.map(folder => <button key={folder.id} onClick={() => handleFolderClick(folder.id)} className="bg-gray-800 hover:bg-gray-700 rounded-lg p-4 text-left transition-colors"><div className="flex items-center gap-3"><Folder className="w-6 h-6 text-emerald-500" /><div><div className="text-gray-100 font-medium">{folder.name}</div><div className="text-gray-500 text-xs">Папка</div></div></div></button>)}</div></div>}
    <div className="mb-4 flex items-center justify-between text-sm text-gray-400"><div>{hasSearch ? `Найдено: ${totalCount} медиа-файлов` : `${totalCount} медиа-файлов всего`}</div>{totalCount > 0 && <div className="text-xs text-gray-500">Показано {items.length} из {totalCount}</div>}</div>
    {isSelectionMode && <div className="sticky top-2 z-20 mb-4 flex items-center justify-between gap-3 bg-gray-800/95 backdrop-blur border border-gray-700 rounded-lg p-3"><span className="text-sm text-gray-200">Выбрано: {selectedIds.size}</span><div className="flex gap-2"><button onClick={() => setSelectedIds(new Set(items.map(item => item.id)))} className="text-sm px-3 py-2 rounded bg-gray-700 hover:bg-gray-600">Все загруженные</button><button onClick={() => confirmDelete([...selectedIds])} disabled={!selectedIds.size || deleteMediaMutation.isPending} className="flex items-center gap-2 text-sm px-3 py-2 rounded bg-red-700 hover:bg-red-600 disabled:opacity-50"><Trash2 className="w-4 h-4" />{deleteMediaMutation.isPending ? 'Удаляю...' : 'Удалить'}</button></div></div>}
    {deleteMediaMutation.error && <div className="mb-4 bg-red-900/50 border border-red-700 rounded-lg p-3 text-red-300 text-sm">{(deleteMediaMutation.error as Error).message}</div>}
    {items.length === 0 && subfolders.length === 0 ? <div className="text-center py-12 text-gray-500">{hasSearch ? 'Ничего не найдено' : 'Пока нет медиа-файлов'}</div> : items.length === 0 ? <div className="text-center py-8 text-gray-500">В этой папке пока нет медиа-файлов</div> : <>
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 auto-rows-[8px] grid-flow-row-dense gap-3 sm:gap-4 mb-8">
        {items.map((item, index) => {
          const selected = selectedIds.has(item.id);
          return <article key={item.id} role="link" tabIndex={0} onClick={() => isSelectionMode ? toggleSelected(item.id) : navigate(`/item/${item.id}`)} onKeyDown={event => { if (event.key === 'Enter') isSelectionMode ? toggleSelected(item.id) : navigate(`/item/${item.id}`); }} className={`group mb-3 sm:mb-4 block break-inside-avoid bg-gray-800 rounded-lg overflow-hidden hover:ring-2 hover:ring-emerald-500 transition-all relative cursor-pointer ${getTileHeightClass(item.id, index, item.media_type)} ${selected ? 'ring-2 ring-emerald-400' : ''}`}>
            {item.image_url ? <ImageWithFallback src={item.image_url} alt={item.title || 'Image'} mediaType={item.media_type} className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300" loading="lazy" /> : <div className="w-full h-full flex items-center justify-center text-gray-500">Нет файла</div>}
            {isSelectionMode && <button aria-label="Выбрать медиафайл" onClick={event => { event.stopPropagation(); toggleSelected(item.id); }} className="absolute top-2 right-2 p-1.5 rounded bg-black/60 text-white">{selected ? <CheckSquare className="w-5 h-5 text-emerald-400" /> : <Square className="w-5 h-5" />}</button>}
            {!isSelectionMode && <button aria-label="Удалить медиафайл" onClick={event => { event.stopPropagation(); confirmDelete([item.id]); }} className="absolute top-2 right-2 p-1.5 rounded bg-black/60 text-white opacity-0 group-hover:opacity-100 focus:opacity-100 hover:text-red-400"><Trash2 className="w-4 h-4" /></button>}
            {item.title && <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/70 to-transparent p-3 pt-10 opacity-0 group-hover:opacity-100 transition-opacity"><p className="text-white text-sm font-medium truncate">{item.title}</p></div>}
            {item.media_type === 'video' && <div className="absolute top-2 left-2 bg-black/60 text-white text-xs px-2 py-1 rounded flex items-center gap-1"><Play className="w-3 h-3" /><span>VIDEO</span></div>}
            {item.media_type === 'gif' && <div className="absolute top-2 left-2 bg-black/60 text-white text-xs px-2 py-1 rounded">GIF</div>}
          </article>;
        })}
      </div>
      <div ref={loadMoreRef} className="h-4" />
      {hasNextPage && <div className="flex justify-center pb-8"><button onClick={() => void fetchNextPage()} disabled={isFetchingNextPage} className="px-4 py-2 rounded-lg bg-gray-800 hover:bg-gray-700 disabled:opacity-60 text-gray-300">{isFetchingNextPage ? 'Загружаю...' : 'Показать ещё'}</button></div>}
    </>}
  </div>;
};

export default ImagesPage;
