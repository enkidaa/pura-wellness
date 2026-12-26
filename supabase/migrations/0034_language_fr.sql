-- The app offers French, the 0007 constraint only allowed it/en.
alter table profiles drop constraint if exists profiles_language_check;
alter table profiles add constraint profiles_language_check check (language in ('it', 'en', 'fr'));
