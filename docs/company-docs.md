# Company documents in the AI chat

Users keep company documents (for example `Company_Mission_2027.pptx`) in a SharePoint folder. The C-01 AI chat can
answer questions about them and set them beside the financial figures.

```
SharePoint: BTC_AI / Documents / 01_APEX / 01_POC     (users add, replace or delete files here)
   │  OneLake shortcut (no copy)
   ▼
lh_aims / Files / company_docs
   │  notebook 03_load_company_docs (scheduled; reads only new or changed files)
   ▼
lh_aims tables: doc_content (one row per slide / page / section / sheet), doc_file (one row per file, status)
   │  table added to the sm_aims semantic model (Direct Lake)
   ▼
App (live-data.js) loads 'doc_content' after start → AI chat tool get_company_documents
```

## Setup

1. **Shortcut.** lh_aims → Files → New shortcut → OneDrive or SharePoint Folder → site
   `https://bbsth.sharepoint.com/sites/BTC_AI` → Documents → 01_APEX → 01_POC → name it `company_docs`.
2. **Notebook.** Import `fabric/notebooks/03_load_company_docs.ipynb`, attach lh_aims as default Lakehouse, Run all,
   then Run → Schedule (for example daily, Asia/Bangkok).
3. **Semantic model.** Open sm_aims → Edit tables → tick `doc_content` → Confirm. Direct Lake picks up new rows on
   its own; no import refresh is needed.
4. **Deploy the app** (merge to `main`). On the Fabric host the chat reads the live table; locally and on GitHub
   Pages it uses the simulated copy in `mockup/data/mock-docs.js`.

Supported files: `.pptx` (slides incl. tables, chart values, speaker notes), `.docx`, `.pdf` (text layer only), `.xlsx`
(first 300 rows per sheet). `doc_file.status` shows `skipped` or `error` with the reason for anything else.

## The chat tool

`get_company_documents({ query?, file_name? })` returns the list of documents with their slides or pages and up to 5
excerpts that best match the key words (up to 8 from the start of the documents when nothing matches), within 12,000
characters. Prompt rule 7 tells the model to quote document figures as stated, cite file and slide, and take actuals
and budget from the financial tools. The sources line shows `Document: <file> (slide …)`.

Limits: keyword matching, not semantic search, so it suits a handful of documents. For many documents, move to an
index (Azure AI Search) and keep the same tool.
