alter table public.ark_attachments drop constraint ark_attachments_kind_check;
alter table public.ark_attachments add constraint ark_attachments_kind_check check (kind in ('pdf','dxf','raster','photo','preview','original'));
