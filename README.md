# ⚡ Energy Breakdown Card

A custom Home Assistant card for visualizing current energy usage with a breakdown by area and entity.

## Screenshots

![Energy Breakdown Card - Light](https://raw.githubusercontent.com/timmo001/ha-card-energy-breakdown/main/docs/screenshot-light.png)
![Energy Breakdown Card - Dark](https://raw.githubusercontent.com/timmo001/ha-card-energy-breakdown/main/docs/screenshot-dark.png)

## Features

- Visualize current energy usage
- Breakdown by area and entity
- Clean and modern interface

<!-- ha-marketplace:exclude-start -->

## Installation

### Marketplace (Recommended)

[![Open your Home Assistant instance and open a repository in the Marketplace.](https://my.home-assistant.io/badges/marketplace_repository.svg)](https://my.home-assistant.io/redirect/marketplace_repository/?owner=timmo001&repository=ha-card-energy-breakdown&category=plugin)

1. Open the repository in the Marketplace with the button above, or add `https://github.com/timmo001/ha-card-energy-breakdown` as a custom repository of the type **Dashboard**
2. Select **Install**
3. Reload your browser

The Marketplace adds the dashboard resource for you.

### Manual

1. Download `energy-breakdown-card.js` from the [latest release](https://github.com/timmo001/ha-card-energy-breakdown/releases/latest)
2. Put it in the `www` folder of your configuration
3. Add `/local/energy-breakdown-card.js` as a dashboard resource of the type **JavaScript module**

<!-- ha-marketplace:exclude-end -->

## Usage

Add the card to your dashboard using the Lovelace UI editor or YAML:

```yaml
type: custom:energy-breakdown-card
power_entity: sensor.energy_consumption
```
