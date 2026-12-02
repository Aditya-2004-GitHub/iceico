import { Component, inject, OnInit, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import type { ContactGroupDto } from '@whatsapp-saas/shared-types';
import { GroupsApiService } from './groups.service';

@Component({
  selector: 'app-groups-list',
  standalone: true,
  imports: [FormsModule, RouterLink],
  template: `
    <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-4">
      <div>
        <h1 class="h3 mb-1">Contact Groups</h1>
        <p class="text-muted mb-0">
          Organize tenant contacts into groups. Membership never implies messaging consent.
        </p>
      </div>
    </div>

    @if (error()) {
      <div class="alert alert-danger" role="alert">{{ error() }}</div>
    }
    @if (success()) {
      <div class="alert alert-success" role="alert">{{ success() }}</div>
    }

    <div class="row g-4">
      <div class="col-12 col-lg-4">
        <div class="card border-0 shadow-sm">
          <div class="card-header bg-white fw-semibold">Create Group</div>
          <div class="card-body">
            <form (ngSubmit)="createGroup()">
              <div class="mb-2">
                <label class="form-label small">Group Name</label>
                <input
                  type="text"
                  class="form-control"
                  name="groupName"
                  required
                  placeholder="VIP Customers"
                  [(ngModel)]="newName"
                />
              </div>
              <div class="mb-3">
                <label class="form-label small">Description (optional)</label>
                <textarea
                  class="form-control"
                  name="groupDescription"
                  rows="2"
                  [(ngModel)]="newDescription"
                ></textarea>
              </div>
              <button
                type="submit"
                class="btn btn-success w-100"
                [disabled]="creating() || !newName.trim()"
              >
                {{ creating() ? 'Creating...' : 'Create Group' }}
              </button>
            </form>
          </div>
        </div>
      </div>

      <div class="col-12 col-lg-8">
        <div class="card border-0 shadow-sm mb-3">
          <div class="card-body d-flex flex-wrap gap-2 align-items-center">
            <input
              type="text"
              class="form-control flex-grow-1"
              style="max-width: 260px"
              placeholder="Search groups..."
              [(ngModel)]="search"
              (keyup.enter)="loadGroups()"
            />
            <select
              class="form-select"
              style="max-width: 150px"
              [(ngModel)]="statusFilter"
              (change)="loadGroups()"
            >
              <option value="active">Active</option>
              <option value="archived">Archived</option>
              <option value="all">All</option>
            </select>
            <button type="button" class="btn btn-dark btn-sm" (click)="loadGroups()">Filter</button>
          </div>
        </div>

        @if (loading()) {
          <div class="card border-0 shadow-sm">
            <div class="card-body text-center py-5 text-muted">Loading groups...</div>
          </div>
        } @else if (groups().length === 0) {
          <div class="card border-0 shadow-sm">
            <div class="card-body text-center py-5 text-muted">No contact groups found.</div>
          </div>
        } @else {
          <div class="card border-0 shadow-sm">
            <div class="table-responsive">
              <table class="table table-hover align-middle mb-0">
                <thead class="table-light">
                  <tr>
                    <th>Name</th>
                    <th>Members</th>
                    <th>Status</th>
                    <th class="text-end">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  @for (grp of groups(); track grp.id) {
                    <tr>
                      <td>
                        <a
                          [routerLink]="['/groups', grp.id]"
                          class="fw-semibold text-decoration-none"
                        >
                          {{ grp.name }}
                        </a>
                        @if (grp.description) {
                          <div class="small text-muted">{{ grp.description }}</div>
                        }
                      </td>
                      <td>
                        <span class="badge bg-light text-dark border">{{ grp.memberCount }}</span>
                      </td>
                      <td>
                        <span
                          class="badge"
                          [class.bg-success-subtle]="!grp.archived"
                          [class.text-success]="!grp.archived"
                          [class.bg-warning-subtle]="grp.archived"
                          [class.text-warning]="grp.archived"
                        >
                          {{ grp.archived ? 'Archived' : 'Active' }}
                        </span>
                      </td>
                      <td class="text-end">
                        <div class="btn-group btn-group-sm">
                          <a [routerLink]="['/groups', grp.id]" class="btn btn-outline-primary">
                            Manage
                          </a>
                          @if (!grp.archived) {
                            <button
                              type="button"
                              class="btn btn-outline-warning"
                              (click)="toggleArchive(grp, true)"
                            >
                              Archive
                            </button>
                          } @else {
                            <button
                              type="button"
                              class="btn btn-outline-success"
                              (click)="toggleArchive(grp, false)"
                            >
                              Restore
                            </button>
                          }
                        </div>
                      </td>
                    </tr>
                  }
                </tbody>
              </table>
            </div>
          </div>
        }
      </div>
    </div>
  `,
})
export class GroupsListComponent implements OnInit {
  private readonly groupsApi = inject(GroupsApiService);

  readonly groups = signal<ContactGroupDto[]>([]);
  readonly loading = signal(false);
  readonly creating = signal(false);
  readonly error = signal<string | null>(null);
  readonly success = signal<string | null>(null);

  newName = '';
  newDescription = '';
  search = '';
  statusFilter: 'active' | 'archived' | 'all' = 'active';

  ngOnInit(): void {
    this.loadGroups();
  }

  loadGroups(): void {
    this.loading.set(true);
    this.error.set(null);
    this.groupsApi
      .list({
        status: this.statusFilter,
        search: this.search.trim() || undefined,
      })
      .subscribe({
        next: (res) => {
          this.groups.set(res.items);
          this.loading.set(false);
        },
        error: (err) => {
          this.error.set(err?.error?.error?.message ?? 'Failed to load groups');
          this.loading.set(false);
        },
      });
  }

  createGroup(): void {
    this.creating.set(true);
    this.error.set(null);
    this.success.set(null);
    this.groupsApi
      .create({
        name: this.newName.trim(),
        description: this.newDescription.trim() || null,
      })
      .subscribe({
        next: () => {
          this.newName = '';
          this.newDescription = '';
          this.creating.set(false);
          this.success.set('Group created.');
          this.loadGroups();
        },
        error: (err) => {
          this.error.set(err?.error?.error?.message ?? 'Failed to create group');
          this.creating.set(false);
        },
      });
  }

  toggleArchive(group: ContactGroupDto, archive: boolean): void {
    this.error.set(null);
    this.success.set(null);
    const req$ = archive ? this.groupsApi.archive(group.id) : this.groupsApi.restore(group.id);
    req$.subscribe({
      next: () => {
        this.success.set(archive ? 'Group archived.' : 'Group restored.');
        this.loadGroups();
      },
      error: (err) => {
        this.error.set(err?.error?.error?.message ?? 'Failed to update group');
      },
    });
  }
}
