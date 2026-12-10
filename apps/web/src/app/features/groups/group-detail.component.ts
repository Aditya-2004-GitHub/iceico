import { Component, computed, inject, OnInit, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';
import type { ContactDto, ContactGroupDto } from '@whatsapp-saas/shared-types';
import { ContactsApiService } from '../contacts/contacts.service';
import { GroupsApiService } from './groups.service';

@Component({
  selector: 'app-group-detail',
  standalone: true,
  imports: [FormsModule, RouterLink],
  template: `
    <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-4">
      <div>
        <h1 class="h3 mb-1">{{ group()?.name || 'Group Details' }}</h1>
        <p class="text-muted mb-0">
          Adding or removing members never alters contact consent status.
        </p>
      </div>
      <a routerLink="/groups" class="btn btn-outline-secondary btn-sm">Back to Groups</a>
    </div>

    @if (error()) {
      <div class="alert alert-danger" role="alert">{{ error() }}</div>
    }
    @if (success()) {
      <div class="alert alert-success" role="alert">{{ success() }}</div>
    }

    @if (loading()) {
      <div class="card border-0 shadow-sm">
        <div class="card-body text-center py-5 text-muted">Loading group...</div>
      </div>
    } @else if (group()) {
      <div class="row g-4">
        <div class="col-12 col-lg-4">
          <div class="card border-0 shadow-sm mb-4">
            <div class="card-header bg-white fw-semibold">Edit Group</div>
            <div class="card-body">
              <div class="mb-2">
                <label class="form-label small">Name</label>
                <input type="text" class="form-control" [(ngModel)]="editName" />
              </div>
              <div class="mb-3">
                <label class="form-label small">Description</label>
                <textarea class="form-control" rows="2" [(ngModel)]="editDescription"></textarea>
              </div>
              <button
                type="button"
                class="btn btn-primary w-100"
                [disabled]="saving()"
                (click)="saveGroup()"
              >
                {{ saving() ? 'Saving...' : 'Update Group' }}
              </button>
            </div>
          </div>

          <div class="card border-0 shadow-sm">
            <div class="card-header bg-white d-flex justify-content-between align-items-center">
              <span class="fw-semibold">Add Contacts to Group</span>
              @if (selectedContactIds().size > 0) {
                <span class="badge text-bg-success">{{ selectedContactIds().size }} selected</span>
              }
            </div>
            <div class="card-body">
              <input
                type="search"
                class="form-control form-control-sm mb-2"
                placeholder="Search contacts by name or phone..."
                [ngModel]="contactSearch()"
                (ngModelChange)="contactSearch.set($event)"
              />
              <div class="d-flex justify-content-between align-items-center mb-2 small">
                <button
                  type="button"
                  class="btn btn-link btn-sm p-0 text-decoration-none"
                  [disabled]="filteredAvailableContacts().length === 0"
                  (click)="selectAllFiltered()"
                >
                  Select all ({{ filteredAvailableContacts().length }})
                </button>
                <button
                  type="button"
                  class="btn btn-link btn-sm p-0 text-decoration-none text-secondary"
                  [disabled]="selectedContactIds().size === 0"
                  (click)="clearSelectedContacts()"
                >
                  Clear
                </button>
              </div>

              <div class="border rounded p-2 mb-3" style="max-height: 240px; overflow-y: auto">
                @for (c of filteredAvailableContacts(); track c.id) {
                  <label
                    class="d-flex align-items-center justify-content-between py-1 px-1 rounded hover-bg-light cursor-pointer"
                  >
                    <span class="d-flex align-items-center gap-2 text-truncate me-2">
                      <input
                        type="checkbox"
                        class="form-check-input mt-0"
                        [checked]="isContactSelected(c.id)"
                        (change)="toggleContactSelection(c.id)"
                      />
                      <span class="text-truncate small">
                        <span class="fw-medium">{{ c.name || c.phoneE164 }}</span>
                        <span class="text-muted"> ({{ c.phoneE164 }})</span>
                      </span>
                    </span>
                    <span
                      class="badge"
                      [class.bg-success]="c.consentStatus === 'OPTED_IN'"
                      [class.bg-danger]="c.consentStatus === 'OPTED_OUT'"
                      [class.bg-secondary]="c.consentStatus === 'UNKNOWN'"
                    >
                      {{ c.consentStatus }}
                    </span>
                  </label>
                } @empty {
                  <div class="text-muted small text-center py-3">
                    @if (availableContacts().length === 0) {
                      No active contacts found.
                    } @else if (nonMemberContacts().length === 0) {
                      All active contacts are already in this group.
                    } @else {
                      No contacts match your search.
                    }
                  </div>
                }
              </div>

              <button
                type="button"
                class="btn btn-success w-100"
                [disabled]="adding() || selectedContactIds().size === 0 || group()!.archived"
                (click)="addMembers()"
              >
                {{
                  adding()
                    ? 'Adding...'
                    : 'Add Selected (' + selectedContactIds().size + ') to Group'
                }}
              </button>
            </div>
          </div>
        </div>

        <div class="col-12 col-lg-8">
          <div class="card border-0 shadow-sm">
            <div class="card-header bg-white d-flex justify-content-between align-items-center">
              <span class="fw-semibold">Members ({{ group()!.memberCount }})</span>
            </div>
            <div class="table-responsive">
              <table class="table table-hover align-middle mb-0">
                <thead class="table-light">
                  <tr>
                    <th>Contact</th>
                    <th>Phone</th>
                    <th>Consent</th>
                    <th class="text-end">Action</th>
                  </tr>
                </thead>
                <tbody>
                  @if (members().length === 0) {
                    <tr>
                      <td colspan="4" class="text-center text-muted py-4">
                        No members in this group yet.
                      </td>
                    </tr>
                  } @else {
                    @for (m of members(); track m.id) {
                      <tr>
                        <td>
                          <a
                            [routerLink]="['/contacts', m.id]"
                            class="text-decoration-none fw-semibold"
                          >
                            {{ m.name || 'Unnamed Contact' }}
                          </a>
                        </td>
                        <td>
                          <code>{{ m.phoneE164 }}</code>
                        </td>
                        <td>
                          <span
                            class="badge"
                            [class.bg-success]="m.consentStatus === 'OPTED_IN'"
                            [class.bg-danger]="m.consentStatus === 'OPTED_OUT'"
                            [class.bg-secondary]="m.consentStatus === 'UNKNOWN'"
                          >
                            {{ m.consentStatus }}
                          </span>
                        </td>
                        <td class="text-end">
                          <button
                            type="button"
                            class="btn btn-outline-danger btn-sm"
                            (click)="removeMember(m.id)"
                          >
                            Remove
                          </button>
                        </td>
                      </tr>
                    }
                  }
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
    }
  `,
})
export class GroupDetailComponent implements OnInit {
  private readonly groupsApi = inject(GroupsApiService);
  private readonly contactsApi = inject(ContactsApiService);
  private readonly route = inject(ActivatedRoute);

  readonly group = signal<ContactGroupDto | null>(null);
  readonly members = signal<ContactDto[]>([]);
  readonly availableContacts = signal<ContactDto[]>([]);
  readonly contactSearch = signal('');
  readonly selectedContactIds = signal<Set<string>>(new Set());
  readonly loading = signal(false);
  readonly saving = signal(false);
  readonly adding = signal(false);
  readonly error = signal<string | null>(null);
  readonly success = signal<string | null>(null);

  readonly nonMemberContacts = computed(() => {
    const memberIdSet = new Set(this.members().map((m) => m.id));
    return this.availableContacts().filter((c) => !memberIdSet.has(c.id));
  });

  readonly filteredAvailableContacts = computed(() => {
    const q = this.contactSearch().trim().toLowerCase();
    const list = this.nonMemberContacts();
    if (!q) {
      return list;
    }
    return list.filter(
      (c) =>
        (c.name ?? '').toLowerCase().includes(q) ||
        c.phoneE164.toLowerCase().includes(q) ||
        (c.email ?? '').toLowerCase().includes(q),
    );
  });

  groupId = '';
  editName = '';
  editDescription = '';

  ngOnInit(): void {
    const id = this.route.snapshot.paramMap.get('groupId');
    if (id) {
      this.groupId = id;
      this.loadAll();
    }
  }

  loadAll(): void {
    this.loading.set(true);
    this.error.set(null);
    this.groupsApi.get(this.groupId).subscribe({
      next: (grp) => {
        this.group.set(grp);
        this.editName = grp.name;
        this.editDescription = grp.description ?? '';
        this.loading.set(false);
      },
      error: (err) => {
        this.error.set(err?.error?.error?.message ?? 'Failed to load group');
        this.loading.set(false);
      },
    });
    this.groupsApi.listMembers(this.groupId).subscribe({
      next: (res) => this.members.set(res.items),
    });
    this.contactsApi.list({ status: 'active', pageSize: 100 }).subscribe({
      next: (res) => this.availableContacts.set(res.items),
    });
  }

  saveGroup(): void {
    this.saving.set(true);
    this.error.set(null);
    this.success.set(null);
    this.groupsApi
      .update(this.groupId, {
        name: this.editName.trim(),
        description: this.editDescription.trim() || null,
      })
      .subscribe({
        next: (updated) => {
          this.group.set(updated);
          this.saving.set(false);
          this.success.set('Group updated.');
        },
        error: (err) => {
          this.error.set(err?.error?.error?.message ?? 'Failed to update group');
          this.saving.set(false);
        },
      });
  }

  isContactSelected(contactId: string): boolean {
    return this.selectedContactIds().has(contactId);
  }

  toggleContactSelection(contactId: string): void {
    const next = new Set(this.selectedContactIds());
    if (next.has(contactId)) {
      next.delete(contactId);
    } else {
      next.add(contactId);
    }
    this.selectedContactIds.set(next);
  }

  selectAllFiltered(): void {
    const next = new Set(this.selectedContactIds());
    for (const c of this.filteredAvailableContacts()) {
      next.add(c.id);
    }
    this.selectedContactIds.set(next);
  }

  clearSelectedContacts(): void {
    this.selectedContactIds.set(new Set());
  }

  addMembers(): void {
    const ids = Array.from(this.selectedContactIds());
    if (ids.length === 0) return;
    this.adding.set(true);
    this.error.set(null);
    this.success.set(null);
    this.groupsApi.addMembers(this.groupId, ids).subscribe({
      next: (res) => {
        this.selectedContactIds.set(new Set());
        this.adding.set(false);
        this.success.set(`Added ${res.addedCount} contact(s) to group.`);
        this.loadAll();
      },
      error: (err) => {
        this.error.set(err?.error?.error?.message ?? 'Failed to add members');
        this.adding.set(false);
      },
    });
  }

  removeMember(contactId: string): void {
    this.error.set(null);
    this.success.set(null);
    this.groupsApi.removeMember(this.groupId, contactId).subscribe({
      next: () => {
        this.success.set('Member removed from group.');
        this.loadAll();
      },
      error: (err) => {
        this.error.set(err?.error?.error?.message ?? 'Failed to remove member');
      },
    });
  }
}
