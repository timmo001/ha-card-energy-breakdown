import { css, CSSResultGroup, html, nothing, PropertyValues } from "lit";
import { customElement, property, query, state } from "lit/decorators.js";
import { classMap } from "lit/directives/class-map.js";
import { styleMap } from "lit/directives/style-map.js";
import memoizeOne from "memoize-one";
import { assert } from "superstruct";
import {
  computeAreaName,
  DeviceConsumptionEnergyPreference,
  fireEvent,
  formatNumber,
  formatNumberString,
  generateEntityFilter,
  getEnergyPreferences,
  haStyleScrollbar,
  HomeAssistant,
  isNumericState,
  isUnavailableState,
  LovelaceCard,
  LovelaceCardEditor,
} from "../ha";
import { BaseElement } from "../utils/base-element";
import { cardStyle } from "../utils/card-styles";
import { registerCustomCard } from "../utils/custom-cards";
import { CARD_DESCRIPTION, CARD_NAME_FRIENDLY, CARD_NAME } from "./const";
import {
  EnergyBreakdownCardConfig,
  energyBreakdownCardConfigStruct,
} from "./energy-breakdown-card-config";

const FETCH_INTERVAL = 60000; // 60 seconds

interface Breakdown {
  id: string;
  name: string;
  value: number;
  floor_id?: string;
}

interface FloorGroup {
  floor_id: string | null;
  floor_name: string;
  floor_level: number | null;
  areas: Breakdown[];
}

interface GroupedBreakdown {
  floorGroups: FloorGroup[];
  untracked: Breakdown | null;
}

declare global {
  interface Window {
    loadCardHelpers?: () => Promise<object>;
  }

  interface HASSDomEvents {
    "hass-more-info": { entityId: string };
  }
}

/**
 * Ids whose `included_in_stat` chain reaches another counted id. Their value
 * is already part of that ancestor, so totals must skip them.
 */
const findNestedIds = (
  devices: DeviceConsumptionEnergyPreference[],
  getId: (device: DeviceConsumptionEnergyPreference) => string | undefined,
  counted: Set<string>
): Set<string> => {
  const deviceByStat = new Map(
    devices.map((device) => [device.stat_consumption, device])
  );

  const nested = new Set<string>();

  for (const device of devices) {
    const id = getId(device);

    if (!id || !counted.has(id)) {
      continue;
    }

    // Bounded because a hand-edited config can make included_in_stat cyclic.
    let ancestor = device.included_in_stat;

    for (let hops = 0; ancestor && hops < devices.length; hops++) {
      const parent = deviceByStat.get(ancestor);

      if (!parent) {
        break;
      }

      const parentId = getId(parent);

      if (parentId && counted.has(parentId)) {
        nested.add(id);
        break;
      }

      ancestor = parent.included_in_stat;
    }
  }

  return nested;
};

let listComponentsLoaded: Promise<void> | undefined;

/**
 * Home Assistant only defines its list components once something that uses
 * them loads, such as a card editor. The glance card's editor imports both,
 * so load it through the card helpers when nothing has defined them yet.
 */
const loadListComponents = (): Promise<void> => {
  listComponentsLoaded ??= (async () => {
    if (
      (customElements.get("ha-list-base") &&
        customElements.get("ha-list-item-base")) ||
      !window.loadCardHelpers
    ) {
      return;
    }

    await window.loadCardHelpers();

    const glanceCard: CustomElementConstructor &
      Partial<Pick<typeof EnergyBreakdownCard, "getConfigElement">> =
      await customElements.whenDefined("hui-glance-card");

    await glanceCard.getConfigElement?.();
  })().catch((error) => {
    console.error("Error loading Home Assistant list components:", error);
  });

  return listComponentsLoaded;
};

registerCustomCard({
  type: CARD_NAME,
  name: CARD_NAME_FRIENDLY,
  description: CARD_DESCRIPTION,
  getEntitySuggestion: (hass, entityId) => {
    if (
      !generateEntityFilter(hass, {
        domain: "sensor",
        device_class: "power",
      })(entityId)
    ) {
      return null;
    }

    return {
      config: {
        type: `custom:${CARD_NAME}`,
        power_entity: entityId,
      },
    };
  },
});

@customElement(CARD_NAME)
export class EnergyBreakdownCard extends BaseElement implements LovelaceCard {
  public static async getConfigElement(): Promise<LovelaceCardEditor> {
    const { EnergyBreakdownCardEditor } =
      await import("./energy-breakdown-card-editor");

    return new EnergyBreakdownCardEditor();
  }

  private get _cardOpacity(): number {
    return (
      this._config?.card_opacity ?? (this._config?.hide_background ? 0 : 100)
    );
  }

  public setConfig(config: EnergyBreakdownCardConfig): void {
    assert(config, energyBreakdownCardConfigStruct);
    this._config = {
      header_current_show: true,
      header_day_show: true,
      breakdown_show: true,
      breakdown_show_untracked: true,
      breakdown_show_zero_values: false,
      breakdown_sort: "name-asc",
      ...config,
    };
  }

  @property({ attribute: false }) public hass!: HomeAssistant;

  @state() private _config?: any;

  @state() private _navigationStack: {
    type: "area" | "entity";
    id?: string;
    name?: string;
  }[] = [];

  @state() private _currentView: "areas" | "entities" = "areas";

  @state() private _dayTotal: number | null = null;

  @state() private _energyDevices: DeviceConsumptionEnergyPreference[] = [];

  @query("ha-card.auto-height") private _autoHeightCard?: HTMLElement | null;

  private _energyDevicesPromise?: Promise<DeviceConsumptionEnergyPreference[]>;

  private _fetchInterval?: number;

  public connectedCallback(): void {
    super.connectedCallback();
    void loadListComponents();
  }

  protected willUpdate(changedProps: PropertyValues): void {
    super.willUpdate(changedProps);

    if (this.hass && !this._energyDevicesPromise) {
      void this._loadEnergyDevices();
    }

    if (changedProps.has("_config") && this._config?.header_day_show) {
      void this._fetchDayTotal();
      this._startPeriodicFetch();
    }
  }

  public static async getStubConfig(
    hass: HomeAssistant
  ): Promise<EnergyBreakdownCardConfig> {
    const powerSensors = Object.keys(hass.states).filter(
      generateEntityFilter(hass, {
        domain: "sensor",
        device_class: "power",
      })
    );

    if (powerSensors.length === 0) {
      return { type: `custom:${CARD_NAME}` };
    }

    const validStates = powerSensors
      .map((id) => hass.states[id])
      .filter((st) => st && isNumericState(st) && !isNaN(Number(st.state)));

    if (validStates.length === 0) {
      return { type: `custom:${CARD_NAME}` };
    }

    const highest = validStates.reduce((best, st) =>
      Number(st.state) > Number(best.state) ? st : best
    );

    return {
      type: `custom:${CARD_NAME}`,
      power_entity: highest.entity_id,
    };
  }

  public getCardSize(): number {
    return 6;
  }

  private _loadEnergyDevices(): Promise<DeviceConsumptionEnergyPreference[]> {
    this._energyDevicesPromise ??= getEnergyPreferences(this.hass).then(
      (prefs) => {
        this._energyDevices = prefs.device_consumption;

        return prefs.device_consumption;
      },
      (error) => {
        // not_found means energy is not set up, so there are no relationships
        if (error?.code !== "not_found") {
          console.error("Error fetching energy preferences:", error);
        }

        return [];
      }
    );

    return this._energyDevicesPromise;
  }

  private async _fetchDayTotal(): Promise<void> {
    if (!this._config?.header_day_show || !this.hass) {
      this._dayTotal = null;

      return;
    }

    try {
      // Get all energy sensors (device_class: energy, state_class: total_increasing)
      const energySensors = Object.keys(this.hass.states).filter((entityId) => {
        const state = this.hass.states[entityId];

        return (
          state &&
          state.attributes.device_class === "energy" &&
          state.attributes.state_class === "total_increasing"
        );
      });

      if (energySensors.length === 0) {
        this._dayTotal = null;

        return;
      }

      const nestedSensors = findNestedIds(
        await this._loadEnergyDevices(),
        (device) => device.stat_consumption,
        new Set(energySensors)
      );

      const countedSensors = energySensors.filter(
        (entityId) => !nestedSensors.has(entityId)
      );

      // Get start of current day
      const startOfDay = new Date();
      startOfDay.setHours(0, 0, 0, 0);

      // Fetch statistics for today using WebSocket API
      const stats = await this.hass.callWS<{
        [entityId: string]: Array<{
          start: number;
          end: number;
          change?: number | null;
        }>;
      }>({
        type: "recorder/statistics_during_period",
        start_time: startOfDay.toISOString(),
        end_time: new Date().toISOString(),
        statistic_ids: countedSensors,
        period: "hour",
        units: { energy: "kWh" },
        types: ["change"],
      });

      // Calculate total energy consumption for the day
      let totalEnergy = 0;

      for (const entityStats of Object.values(stats)) {
        for (const stat of entityStats) {
          if (stat.change !== null && stat.change !== undefined) {
            totalEnergy += stat.change;
          }
        }
      }

      this._dayTotal = totalEnergy;
    } catch (error) {
      console.error("Error fetching day total energy:", error);
      this._dayTotal = null;
    }
  }

  private _startPeriodicFetch(): void {
    if (this._fetchInterval) {
      clearInterval(this._fetchInterval);
      this._fetchInterval = undefined;
    }

    this._fetchInterval = window.setInterval(() => {
      void this._fetchDayTotal();
    }, FETCH_INTERVAL);
  }

  public getGridOptions(): any {
    const onlyOneHeaderShown =
      (this._config?.header_current_show ? 1 : 0) +
        (this._config?.header_day_show ? 1 : 0) ===
      1;

    return {
      columns: 9,
      rows: 3,
      min_columns: onlyOneHeaderShown ? 5 : 8,
      min_rows: 1,
    };
  }

  protected render() {
    if (!this._config || !this.hass) {
      return nothing;
    }

    const entityId = this._config.power_entity;
    const currentStateObj = entityId ? this.hass.states[entityId] : undefined;

    const powerEntityCompatible = currentStateObj
      ? currentStateObj.attributes.device_class === "power"
      : true;

    if (!powerEntityCompatible) {
      return html`<ha-alert alert-type="error">
        Invalid power entity
      </ha-alert>`;
    }

    const uom = currentStateObj?.attributes.unit_of_measurement;

    const powerEntityIcon = this._config.header_current_icon?.length
      ? this._config.header_current_icon
      : "mdi:lightning-bolt";

    const todayIcon = this._config.header_day_icon?.length
      ? this._config.header_day_icon
      : "mdi:calendar-today";

    const _computeBreakdown = memoizeOne(
      (
        hass: any,
        powerEntityId?: string,
        powerEntityState?: string,
        config?: any,
        energyDevices: DeviceConsumptionEnergyPreference[] = []
      ): GroupedBreakdown => {
        const areaPowerEntities = Object.values(hass.areas)
          .map((area: any) => {
            const areaName = computeAreaName(area);

            if (!areaName) {
              return null;
            }

            const powerEntityIds = Object.keys(hass.states).filter(
              generateEntityFilter(hass, {
                domain: "sensor",
                device_class: "power",
                area: area.area_id,
              })
            );

            const validPowerEntities = powerEntityIds
              .map((id) => hass.states[id])
              .filter(
                (st) =>
                  st &&
                  st.entity_id !== powerEntityId &&
                  isNumericState(st) &&
                  !isNaN(Number(st.state))
              );

            return { area, areaName, validPowerEntities };
          })
          .filter((entry) => entry !== null);

        const nestedPowerEntities = findNestedIds(
          energyDevices,
          (device) => device.stat_rate,
          new Set(
            areaPowerEntities.reduce<string[]>(
              (ids, { validPowerEntities }) => [
                ...ids,
                ...validPowerEntities.map((st) => st.entity_id),
              ],
              []
            )
          )
        );

        let breakdowns = areaPowerEntities
          .map(({ area, areaName, validPowerEntities }): Breakdown | null => {
            const sum = validPowerEntities
              .filter((entity) => !nestedPowerEntities.has(entity.entity_id))
              .reduce((acc, entity) => acc + Number(entity.state), 0);

            // Only show areas that have power sensors
            if (validPowerEntities.length > 0) {
              return {
                id: area.area_id,
                name: areaName,
                value: sum,
                floor_id: area.floor_id,
              };
            }

            return null;
          })
          .filter((bd) => bd !== null);

        // Calculate untracked value before filtering
        let untrackedItem: Breakdown | null = null;

        if (powerEntityState && config?.breakdown_show_untracked !== false) {
          const untrackedValue =
            Number(powerEntityState) -
            breakdowns.reduce((acc, bd) => acc + bd.value, 0);

          if (untrackedValue > 0 || config?.breakdown_show_zero_values) {
            untrackedItem = {
              id: "untracked",
              name: "Untracked",
              value: untrackedValue,
            };
          }
        }

        // Filter out zero values if option is disabled
        if (config?.breakdown_show_zero_values === false) {
          breakdowns = breakdowns.filter((bd) => bd.value > 0);
        }

        // Group areas by floor
        const floorGroupsMap = new Map<string | null, Breakdown[]>();
        const noFloorAreas: Breakdown[] = [];

        for (const breakdown of breakdowns) {
          const floorId = breakdown.floor_id || null;

          if (floorId === null) {
            noFloorAreas.push(breakdown);
          } else {
            const floorGroup = floorGroupsMap.get(floorId);

            if (floorGroup) {
              floorGroup.push(breakdown);
            } else {
              floorGroupsMap.set(floorId, [breakdown]);
            }
          }
        }

        // Sort areas within each floor group
        const sortOption = config?.breakdown_sort || "name-asc";
        const [sortBy, sortOrder] = sortOption.split("-");

        const sortBreakdowns = (a: Breakdown, b: Breakdown) => {
          let comparison = 0;

          if (sortBy === "value") {
            comparison = a.value - b.value;
          } else {
            comparison = a.name.localeCompare(b.name);
          }

          return sortOrder === "desc" ? -comparison : comparison;
        };

        // Sort areas in each floor group
        floorGroupsMap.forEach((areas) => {
          areas.sort(sortBreakdowns);
        });
        noFloorAreas.sort(sortBreakdowns);

        // Create floor groups with floor information
        const floorGroups: FloorGroup[] = [];

        // Add floors with level information
        const floorsWithLevel: FloorGroup[] = [];
        const floorsWithoutLevel: FloorGroup[] = [];

        floorGroupsMap.forEach((areas, floorId) => {
          const floor =
            floorId && hass.floors ? hass.floors[floorId] : undefined;

          if (floor) {
            const floorGroup: FloorGroup = {
              floor_id: floorId,
              floor_name: floor.name,
              floor_level: floor.level ?? null,
              areas: areas,
            };

            if (floor.level !== null && floor.level !== undefined) {
              floorsWithLevel.push(floorGroup);
            } else {
              floorsWithoutLevel.push(floorGroup);
            }
          }
        });

        // Sort floors by level (ascending)
        floorsWithLevel.sort((a, b) => {
          const levelA = a.floor_level ?? Infinity;
          const levelB = b.floor_level ?? Infinity;

          return levelA - levelB;
        });

        // Add floors with levels first, then floors without levels
        floorGroups.push(...floorsWithLevel, ...floorsWithoutLevel);

        // Add "No Floor" group at the end if there are areas without floors
        if (noFloorAreas.length > 0) {
          floorGroups.push({
            floor_id: null,
            floor_name: "No Floor",
            floor_level: null,
            areas: noFloorAreas,
          });
        }

        return {
          floorGroups,
          untracked: untrackedItem,
        };
      }
    );

    const breakdown = _computeBreakdown(
      this.hass,
      entityId,
      currentStateObj?.state,
      this._config,
      this._energyDevices
    );

    const configuredRows =
      this._config.grid_options?.rows ?? this.getGridOptions().rows;

    const autoHeight = configuredRows === "auto";

    // An automatic height has room for everything
    const gridRows = autoHeight ? Infinity : Number(configuredRows);

    const _computeEntityBreakdown = memoizeOne(
      (
        hass: any,
        areaId: string,
        powerEntityId?: string,
        config?: any
      ): Breakdown[] => {
        const powerEntityIds = Object.keys(hass.states).filter(
          generateEntityFilter(hass, {
            domain: "sensor",
            device_class: "power",
            area: areaId,
          })
        );

        const validPowerEntities = powerEntityIds
          .map((id) => hass.states[id])
          .filter(
            (st) =>
              st &&
              st.entity_id !== powerEntityId &&
              isNumericState(st) &&
              !isNaN(Number(st.state))
          );

        let entities = validPowerEntities.map((entity) => ({
          id: entity.entity_id,
          name: hass.states[entity.entity_id]?.attributes.friendly_name ?? "",
          value: Number(entity.state),
        }));

        // Filter out zero values if option is disabled
        if (config?.breakdown_show_zero_values === false) {
          entities = entities.filter((entity) => entity.value > 0);
        }

        return entities.sort((a, b) => b.value - a.value);
      }
    );

    const currentNavigation =
      this._navigationStack[this._navigationStack.length - 1];

    const showBackButton =
      this._currentView === "entities" && currentNavigation;

    return html`<ha-card
      style=${styleMap({ "--card-opacity": `${this._cardOpacity}%` })}
      class=${classMap({
        "hide-background": this._cardOpacity === 0,
        translucent: this._cardOpacity < 100,
        "auto-height": autoHeight,
      })}
    >
      ${
        this._config?.header_current_show || this._config?.header_day_show
          ? html`
              <div
                class=${classMap({
                  heading: true,
                  "reduced-padding": gridRows < 3,
                  "with-day-total": this._config?.header_day_show,
                  "breakdown-hidden": this._config?.breakdown_show === false,
                })}
              >
                ${
                  this._config?.header_current_show
                    ? html`
                        <div
                          class="power-section"
                          @click=${() => this._handleCurrentClick()}
                        >
                          <div class="section-value">
                            <ha-icon
                              class="icon"
                              .icon=${powerEntityIcon}
                            ></ha-icon>
                            <span class="value"
                              >${
                                currentStateObj
                                  ? isUnavailableState(currentStateObj.state)
                                    ? "N/A"
                                    : formatNumberString(
                                        currentStateObj.state,
                                        this.hass.locale,
                                        {
                                          maximumFractionDigits: 1,
                                        }
                                      )
                                  : "--.-"
                              }</span
                            >
                            <span class="measurement"
                              >${
                                currentStateObj &&
                                !isUnavailableState(currentStateObj.state)
                                  ? uom
                                  : "W"
                              }</span
                            >
                          </div>
                          ${
                            !this._config?.header_current_title_hide &&
                            gridRows > 1
                              ? html`<div class="section-label">Current</div>`
                              : nothing
                          }
                        </div>
                      `
                    : nothing
                }
                ${
                  this._config?.header_day_show
                    ? html`
                        <div
                          class="day-total-section"
                          @click=${() => this._handleDayTotalClick()}
                        >
                          <div class="section-value">
                            <ha-icon class="icon" .icon=${todayIcon}></ha-icon>
                            <span class="value"
                              >${
                                this._dayTotal !== null
                                  ? formatNumber(
                                      this._dayTotal,
                                      this.hass.locale,
                                      {
                                        maximumFractionDigits: 1,
                                      }
                                    )
                                  : "--.-"
                              }</span
                            >
                            <span class="measurement">kWh</span>
                          </div>
                          ${
                            !this._config?.header_day_title_hide && gridRows > 1
                              ? html`<div class="section-label">Today</div>`
                              : nothing
                          }
                        </div>
                      `
                    : nothing
                }
              </div>
            `
          : nothing
      }
      ${
        this._config?.breakdown_show && gridRows > 1
          ? html`
              <div class="breakdown ha-scrollbar">
                ${
                  showBackButton
                    ? html`
                        <div class="navigation-header">
                          <ha-icon-button-arrow-prev
                            @click=${() => this._goBack()}
                            .hass=${this.hass}
                          ></ha-icon-button-arrow-prev>
                          <span class="navigation-title"
                            >${currentNavigation?.name}</span
                          >
                        </div>
                      `
                    : nothing
                }
                <ha-list-base>
                  ${
                    this._currentView === "areas"
                      ? (() => {
                          const items: any[] = [];
                          breakdown.floorGroups.forEach(
                            (floorGroup, groupIdx) => {
                              // Add floor divider (not before the first group)
                              if (groupIdx > 0) {
                                items.push(
                                  html`<hr class="divider floor-divider" />`
                                );
                              }

                              // Add floor header item
                              const floorTotal = floorGroup.areas.reduce(
                                (sum, area) => sum + area.value,
                                0
                              );

                              items.push(html`
                                <ha-list-item-base class="floor-header">
                                  <span slot="headline"
                                    >${floorGroup.floor_name}</span
                                  >
                                  <span class="meta" slot="end"
                                    >${formatNumber(
                                      floorTotal,
                                      this.hass.locale,
                                      {
                                        maximumFractionDigits: 1,
                                      }
                                    )}
                                    W</span
                                  >
                                </ha-list-item-base>
                              `);

                              // Add areas in this floor group
                              floorGroup.areas.forEach((area) => {
                                items.push(html`
                                  <ha-list-item-base
                                    interactive
                                    @click=${this._createAreaClickHandler(area)}
                                  >
                                    <span slot="headline">${area.name}</span>
                                    <span class="meta" slot="end"
                                      >${formatNumber(
                                        area.value,
                                        this.hass.locale,
                                        {
                                          maximumFractionDigits: 1,
                                        }
                                      )}
                                      W</span
                                    >
                                  </ha-list-item-base>
                                `);
                              });
                            }
                          );

                          // Add untracked item with divider if it exists
                          if (breakdown.untracked) {
                            items.push(html`<hr class="divider" />`);
                            items.push(html`
                              <ha-list-item-base class="untracked-item">
                                <span slot="headline"
                                  >${breakdown.untracked.name}</span
                                >
                                <span class="meta" slot="end"
                                  >${formatNumber(
                                    breakdown.untracked.value,
                                    this.hass.locale,
                                    {
                                      maximumFractionDigits: 1,
                                    }
                                  )}
                                  W</span
                                >
                              </ha-list-item-base>
                            `);
                          }

                          return items;
                        })()
                      : currentNavigation?.id
                        ? _computeEntityBreakdown(
                            this.hass,
                            currentNavigation.id,
                            entityId,
                            this._config
                          ).map(
                            (entity) => html`
                              <ha-list-item-base
                                interactive
                                @click=${this._createEntityClickHandler(entity)}
                              >
                                <span slot="headline">${entity.name}</span>
                                <span class="meta" slot="end"
                                  >${formatNumber(
                                    entity.value,
                                    this.hass.locale,
                                    {
                                      maximumFractionDigits: 1,
                                    }
                                  )}
                                  ${uom ?? ""}</span
                                >
                              </ha-list-item-base>
                            `
                          )
                        : nothing
                  }
                </ha-list-base>
              </div>
            `
          : nothing
      }
    </ha-card>`;
  }

  private _handleCurrentClick(): void {
    if (!this._config?.power_entity) return;
    fireEvent(this, "hass-more-info", { entityId: this._config.power_entity });
  }

  private _handleDayTotalClick(): void {
    if (!this._config?.header_day_show) return;
    window.location.href = `/energy`;
  }

  private _handleAreaClick(area: Breakdown): void {
    if (area.id === "untracked") return;

    this._navigationStack.push({
      type: "area",
      id: area.id,
      name: area.name,
    });
    this._currentView = "entities";
    this._scrollBackToTop();
  }

  private _handleEntityClick(entity: Breakdown): void {
    if (!entity.id) return;
    fireEvent(this, "hass-more-info", { entityId: entity.id });
  }

  private _createAreaClickHandler(area: Breakdown) {
    return () => this._handleAreaClick(area);
  }

  private _createEntityClickHandler(entity: Breakdown) {
    return () => this._handleEntityClick(entity);
  }

  private _goBack(): void {
    if (this._navigationStack.length > 0) {
      this._navigationStack.pop();
      this._currentView = "areas";
      this._scrollBackToTop();
    }
  }

  // At an automatic height the card's height follows the list, which can leave
  // it above the screen. Anywhere else the page stays put.
  private _scrollBackToTop(): void {
    void this.updateComplete.then(() => {
      if (this._autoHeightCard && this.getBoundingClientRect().top < 0) {
        this.scrollIntoView({ block: "start" });
      }
    });
  }

  static get styles(): CSSResultGroup {
    return [
      super.styles,
      cardStyle,
      haStyleScrollbar,
      css`
        :host {
          scroll-margin-top: calc(var(--header-height, 56px) + 8px);
        }

        ha-card {
          height: 100%;
          display: flex;
          flex-direction: column;
          align-items: center;
          justify-content: flex-start;
          gap: 8px;
          overflow-x: clip;
        }

        ha-card.translucent {
          background: color-mix(
            in srgb,
            var(--ha-card-background, var(--card-background-color, white))
              var(--card-opacity),
            transparent
          );
          border-color: color-mix(
            in srgb,
            var(--ha-card-border-color, var(--divider-color, #e0e0e0))
              var(--card-opacity),
            transparent
          );
          box-shadow: none;
        }

        .heading {
          width: fit-content;
          position: relative;
          display: flex;
          align-items: center;
          justify-content: center;
          padding: 12px 12px 0;
          gap: 2px;
          pointer-events: all;
          cursor: pointer;
          line-height: var(--ha-line-height-normal);
        }

        .heading.with-day-total {
          justify-content: space-around;
          width: 100%;
          gap: 16px;
        }

        .heading.breakdown-hidden {
          flex: 1;
        }

        .power-section,
        .day-total-section {
          display: flex;
          flex-direction: column;
          align-items: center;
        }

        .section-label {
          font-size: var(--ha-font-size-body-2);
          color: var(--secondary-text-color);
          line-height: var(--ha-line-height-body-2);
          text-align: center;
          font-style: italic;
        }

        .section-value {
          display: flex;
          align-items: center;
          gap: 2px;
        }

        .section-value .icon {
          --mdc-icon-size: var(--ha-font-size-3xl);
        }

        .section-value .value {
          font-size: var(--ha-font-size-5xl);
          font-weight: var(--ha-font-weight-light);
          color: var(--primary-text-color);
        }

        .section-value .measurement {
          padding-bottom: 10px;
          align-self: flex-end;
          font-size: var(--ha-font-size-xl);
          color: var(--secondary-text-color);
        }
        .heading.reduced-padding {
          padding: 8px 8px 0;
        }
        .heading.reduced-padding {
          line-height: var(--ha-line-height-condensed);
        }

        .heading .icon {
          --mdc-icon-size: var(--ha-font-size-3xl);
        }
        .heading.single-row .icon {
          --mdc-icon-size: var(--ha-font-size-2xl);
        }

        .heading .value {
          font-size: var(--ha-font-size-5xl);
          font-weight: var(--ha-font-weight-light);
        }
        .heading.single-row .value {
          font-size: var(--ha-font-size-4xl);
        }

        .heading .measurement {
          padding-bottom: 10px;
          align-self: flex-end;
          font-size: var(--ha-font-size-xl);
          color: var(--secondary-text-color);
        }
        .heading.single-row .measurement {
          padding-bottom: 8px;
          font-size: var(--ha-font-size-l);
        }

        .breakdown {
          flex: 1 1 auto;
          min-height: 0;
          overflow: auto;
          width: 100%;
        }

        .auto-height .heading {
          line-height: var(--ha-line-height-condensed);
        }

        .auto-height .heading.breakdown-hidden {
          padding-bottom: 12px;
        }

        .auto-height .breakdown {
          overflow: visible;
        }

        .auto-height .navigation-header {
          top: var(--header-height, 56px);
        }

        ha-list-item-base {
          font-size: var(--ha-font-size-l);
          line-height: var(--ha-line-height-condensed);
          --ha-row-item-padding-block: var(--ha-space-2);
          --ha-row-item-min-height: 0;
        }

        ha-list-item-base[interactive] {
          cursor: pointer;
        }

        ha-list-item-base[interactive]:hover::part(base) {
          background-color: var(--ha-color-fill-neutral-quiet-hover);
        }

        ha-list-item-base.floor-header,
        ha-list-item-base.untracked-item {
          color: var(--secondary-text-color);
          font-weight: var(--ha-font-weight-medium);
          font-style: italic;
        }

        .divider {
          margin: 0;
          border: none;
          border-top: 1px solid var(--divider-color);
        }

        .divider.floor-divider {
          opacity: 0.4;
        }

        .navigation-header {
          display: flex;
          align-items: center;
          gap: 8px;
          padding: 0 8px 2px;
          border-bottom: 1px solid var(--divider-color);
          background-color: var(--card-background-color);
          position: sticky;
          top: 0;
          z-index: 1;
        }

        .navigation-header ha-icon-button-arrow-prev {
          --mdc-icon-button-size: 32px;
          --mdc-icon-size: 20px;
        }

        .navigation-title {
          font-size: var(--ha-font-size-body-1);
          font-weight: var(--ha-font-weight-medium);
          color: var(--primary-text-color);
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
          flex: 1;
        }

        .meta {
          color: var(--secondary-text-color);
        }
      `,
    ];
  }
}

console.log("%c ⚡ Energy Breakdown Card", "color: #007bff; font-weight: bold");
