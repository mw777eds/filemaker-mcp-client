# 📄 Spec: User Connection Preflight and Refresh

## 🎯 Purpose

This feature allows admins to:

* Test and record a user's real permissions (CRUD) against specific FileMaker tables using OData.
* Dynamically enable or disable MCP tools per table and operation.
* Include granular control over container-related tools (upload, link, delete) during connection **refresh**.

It supports both **initial setup (preflight)** and **ongoing refresh** workflows.

---

## 🧩 Functional Areas

### 🔹 1. Preflight for User

**Goal:** Determine the actual data capabilities a FileMaker account has across multiple files/tables and reflect them in MCP tool configuration.

#### 🔄 Workflow:

1. Admin enters the target user’s credentials.
2. System performs an MCP `preflight_connection` request with those credentials.
3. Response returns list of files, tables, and scripts visible to that user.
4. For each table:

   * Admin selects one test field (preferably a basic text field).
   * Script logs in as the target user and tests:

     * **Create** — try to add a record.
     * **Read** — try to read that record.
     * **Update** — try updating the selected field.
     * **Delete** — try deleting the record.
   * If the user cannot create, the system logs in as full access to create a test record, then continues remaining tests as the user.
5. MCP tool toggles (checkboxes) appear based on actual test results, and the admin can override (e.g., force-disable Update).
6. Upon saving, all applicable tools are created via `add_connection`, respecting checkbox state.

### 🔹 2. Refresh Connection for User

**Goal:** Re-evaluate user permissions for existing MCP connection, and allow admin to adjust tool availability, including container-specific tools.

#### 🔁 Workflow:

1. Admin re-enters target user credentials.
2. The system re-runs `preflight_connection` with those credentials.
3. Previously selected tables and test fields are reused.
4. CRUD re-tests are performed as above.
5. For each table and selected field:

   * Update checkboxes for Create, Read, Update, Delete.
   * Update MCP tool states using `update_tool`.

#### 🧱 Additional for Container Fields:

* For each container field in a table:

  * Present a dropdown (under that table) listing each container field.
  * For each container field, provide checkboxes:

    * Upload → `upload_<table>_<field>_file`
    * Get Link → `get_<table>_<field>_link`
    * Delete → \[optional if supported]
* These checkboxes are only shown during **refresh** (not on initial add).
* Admin may disable any of these container tools using `update_tool`.
* Changes persist across sessions.

---

## 🗂️ Tool Naming Conventions (Verified)

* **CRUD Tools**:

  * `create_<table>_record`
  * `search_<table>_records`
  * `update_<table>_record`
  * `delete_<table>_record`

* **Script Tools**:

  * `execute_<script>_script`

* **Container Tools**:

  * `upload_<table>_<field>_file`
  * `get_<table>_<field>_link`
  * (Optional) `delete_<table>_<field>_file`

---

## ✅ Deliverables

* UI for running Preflight and Refresh
* Credential input interface
* CRUD tester per table/field
* Container tool toggles during refresh
* Calls to `preflight_connection`, `add_connection`, `refresh_connection`, `update_tool`
* Persist configuration in FileMaker for reuse

---

## 🧠 Notes

* During initial `add_connection`, container tools are always created automatically if container fields exist.
* During `refresh_connection`, container tool visibility is controlled manually.
* All test actions are done via Data API using the same username/password supplied.
* The goal is to make sure MCP tools reflect actual permissions but allow developer override.

