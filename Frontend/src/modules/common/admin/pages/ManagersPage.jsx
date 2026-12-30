import React, { useEffect, useState } from "react";
import { adminAPI } from "@food/api";
import { toast } from "sonner";
import { Loader2, Edit2, Trash2 } from "lucide-react";

const emptyForm = { name: "", email: "", mobile: "" };
const inputClass = "w-full border border-slate-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500";

export default function ManagersPage() {
  const [managers, setManagers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [editId, setEditId] = useState(null);
  const [form, setForm] = useState(emptyForm);

  const load = async () => {
    try {
      const response = await adminAPI.getManagers();
      setManagers(response?.data?.data?.managers || []);
    } catch (error) {
      toast.error(error?.response?.data?.message || "Failed to load managers");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const reset = () => {
    setEditId(null);
    setForm(emptyForm);
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    setSaving(true);
    try {
      if (editId) await adminAPI.updateManager(editId, form);
      else await adminAPI.createManager(form);
      toast.success(editId ? "Manager updated" : "Manager added");
      reset();
      await load();
    } catch (error) {
      toast.error(error?.response?.data?.message || "Failed to save manager");
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (manager) => {
    if (!window.confirm(`Delete manager ${manager.name}?`)) return;
    try {
      await adminAPI.deleteManager(manager._id);
      toast.success("Manager deleted");
      if (editId === manager._id) reset();
      await load();
    } catch (error) {
      toast.error(error?.response?.data?.message || "Failed to delete manager");
    }
  };

  const field = (key, label, type) => (
    <label className="block">
      <span className="block text-sm font-medium text-slate-700 mb-1">{label}</span>
      <input
        type={type}
        required
        value={form[key]}
        onChange={(e) => setForm((prev) => ({ ...prev, [key]: e.target.value }))}
        className={inputClass}
      />
    </label>
  );

  return (
    <div className="p-4 md:p-6 space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-slate-900">Managers</h1>
        <p className="text-sm text-slate-500">These details are shown to restaurants and sellers.</p>
      </div>

      <form onSubmit={handleSubmit} className="bg-white border border-slate-200 rounded-xl p-4 space-y-4">
        <div className="grid gap-4 md:grid-cols-3">
          {field("name", "Name", "text")}
          {field("email", "Email", "email")}
          {field("mobile", "Mobile number", "tel")}
        </div>
        <div className="flex gap-2">
          <button type="submit" disabled={saving} className="px-4 py-2 rounded-lg bg-slate-900 text-white text-sm font-semibold disabled:opacity-50">
            {saving ? "Saving..." : editId ? "Update manager" : "Add manager"}
          </button>
          {editId && (
            <button type="button" onClick={reset} className="px-4 py-2 rounded-lg border border-slate-300 text-sm font-semibold">
              Cancel
            </button>
          )}
        </div>
      </form>

      <div className="bg-white border border-slate-200 rounded-xl overflow-x-auto">
        {loading ? (
          <Loader2 className="w-6 h-6 animate-spin text-slate-500 mx-auto my-6" />
        ) : managers.length === 0 ? (
          <p className="text-center text-sm text-slate-500 py-6">No managers added yet</p>
        ) : (
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-left text-slate-600">
              <tr>
                <th className="p-3">Name</th>
                <th className="p-3">Email</th>
                <th className="p-3">Mobile</th>
                <th className="p-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {managers.map((manager) => (
                <tr key={manager._id} className="border-t border-slate-100">
                  <td className="p-3 font-medium text-slate-900">{manager.name}</td>
                  <td className="p-3">{manager.email}</td>
                  <td className="p-3">{manager.mobile}</td>
                  <td className="p-3 text-right whitespace-nowrap">
                    <button
                      type="button"
                      aria-label="Edit"
                      className="p-2 hover:bg-slate-100 rounded-lg"
                      onClick={() => {
                        setEditId(manager._id);
                        setForm({ name: manager.name, email: manager.email, mobile: manager.mobile });
                      }}
                    >
                      <Edit2 className="w-4 h-4" />
                    </button>
                    <button type="button" aria-label="Delete" className="p-2 hover:bg-red-50 text-red-600 rounded-lg" onClick={() => handleDelete(manager)}>
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
