-- Member photos (Dec 7, 2026): members.depiction_url (in the table since the first migration, never
-- filled until now) holds Congress.gov's photo link for the member, and depiction_credit the credit
-- line Congress.gov gives with it, as plain text. The nightly sync fills both from Congress.gov's
-- /member/congress/{congress} list (packages/sync/src/member-photos.ts). The site shows the photo
-- from Congress.gov's own address; nothing is stored here but the link and the credit.
alter table members add column if not exists depiction_credit text;
