export { railwayClient as supabase } from './railway';

// Types
export type ItemType = 'text' | 'image' | 'quote';

export type MediaType = 'image' | 'gif' | 'video';

export interface Folder {
  id: string;
  name: string;
  slug: string;
  parent_id?: string;
  path?: string;
  level: number;
  content_types: string[];
  created_at: string;
  parent?: Folder;
  children?: Folder[];
}

export interface Item {
  id: string;
  type: ItemType;
  title?: string;
  body?: string;
  preview?: string;
  image_url?: string;
  folder_id?: string;
  folder?: Folder;
  media_type?: MediaType;
  tags: string[];
  people: string[];
  taken_at?: string;
  created_at: string;
  updated_at: string;
  is_pinned: boolean;
  hash?: string;
  is_draft: boolean;
  reactions?: {
    heart: number;
    eyes: number;
    grinning: number;
    bird: number;
  };
}