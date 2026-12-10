export interface Resource {
  id: string;
  title: string;
  // owner: string;
  resourceUrl: string;
  sourceUrl: string;
  imageUrl?: string | null;
  createdAt: string;
  tags?: string[];
}

export interface ResourceFormData {
  title: string;
  resourceUrl: string;
  tags: string[];
  sourceUrl: string;
}
