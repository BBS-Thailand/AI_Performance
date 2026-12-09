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
3. **Semantic model.** sm_aims is built by notebook 02, so the web *Edit tables* button stays disabled. Either run
   notebook 02 again (it now adds `doc_content` when the table exists, and replaces the model), or add the table
   alone with the cell below in any notebook attached to lh_aims. Direct Lake then picks up new rows on its own.
   ```python
   %pip install -q semantic-link-labs
   import sempy.fabric as fabric
   from sempy_labs.tom import connect_semantic_model
   COLS = [("file_path", "String"), ("file_name", "String"), ("file_type", "String"), ("modified_at", "DateTime"),
           ("unit_type", "String"), ("unit_no", "Int64"), ("title", "String"), ("text", "String"), ("notes", "String"),
           ("loaded_at", "DateTime")]
   with connect_semantic_model(dataset="sm_aims", readonly=False) as tom:
       # Same Lakehouse connection as fact_financial (in sm_aims it is named DL_Lakehouse, not DatabaseQuery)
       ref = next(iter(tom.model.Tables["fact_financial"].Partitions)).Source
       expr, schema = ref.ExpressionSource.Name, ref.SchemaName
       # The library saves on exit even after an error, so remove a half-added table first
       if any(t.Name == "doc_content" for t in tom.model.Tables):
           tom.model.Tables.Remove(tom.model.Tables["doc_content"])
       tom.add_table(name="doc_content")
       tom.add_entity_partition(table_name="doc_content", entity_name="doc_content", expression=expr, schema_name=schema or None)
       for name, dtype in COLS:
           tom.add_data_column(table_name="doc_content", column_name=name, source_column=name, data_type=dtype)
   fabric.refresh_dataset(dataset="sm_aims", refresh_type="full")
   display(fabric.evaluate_dax("sm_aims", "EVALUATE TOPN(3, 'doc_content')"))   # check: 3 rows of slide text
   ```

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
